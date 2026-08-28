import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { fromPartial } from '@total-typescript/shoehorn';
import type {
  CiContext,
  CiParams,
  CiRunnerResult,
  CloudflareArtifacts,
  RunnerConfig,
} from './types';
import type { Bindings } from '../env';

const mocks = vi.hoisted(() => ({
  runCiStep: vi.fn(),
}));

vi.mock('../ci/capabilities', () => ({
  runCiStep: mocks.runCiStep,
}));

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    readonly env: unknown;

    constructor(_context: unknown, env: unknown) {
      this.env = env;
    }
  },
}));

import { CIWorkflow } from './ci-workflow';
import { CiRunnerFailure } from './failures';

abstract class TestBaseWorkflow extends CIWorkflow<CloudflareArtifacts> {
  protected override getProvider() {
    return Promise.resolve({
      info: vi.fn().mockResolvedValue({
        remote: 'https://example.com/repo.git',
      }),
      readCommit: vi.fn(),
      readTree: vi.fn(),
    });
  }
}

class TestWorkflow extends TestBaseWorkflow {
  installResult: CiRunnerResult | undefined;
  nativeStep: WorkflowStep | undefined;

  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    this.nativeStep = step;
    const deps = await ci.runner({
      name: 'install',
      command: 'bun install --frozen-lockfile',
      outputs: [{ path: 'node_modules' }],
      key: () => 'dependencies-key',
    });
    this.installResult = deps;
    await ci.runner({
      name: 'build',
      command: 'bun run build',
      cwd: 'apps/example',
      inputs: deps.outputs,
      outputs: [{ path: 'apps/example/dist' }],
      key: () => 'production',
      env: { NODE_ENV: 'production' },
      config: {
        retries: { limit: 1, delay: 1_000 },
        timeout: 300_000,
        commandTimeoutMs: 240_000,
        outputRetentionSeconds: 7 * 24 * 60 * 60,
      },
    });
  }
}

class DataflowWorkflow extends TestBaseWorkflow {
  firstResult: CiRunnerResult | undefined;

  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    const first = await ci.runner({
      name: 'first',
      command: 'touch first',
      outputs: [{ path: './' }],
      key: () => 'first-v1',
    });
    this.firstResult = first;
    await ci.runner({
      name: 'second',
      command: 'test -f first',
      inputs: first.outputs,
    });
  }
}

class ParallelWorkflow extends TestBaseWorkflow {
  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    await Promise.all([
      ci.runner({ name: 'first', command: 'run first' }),
      ci.runner({ name: 'second', command: 'run second' }),
    ]);
  }
}

class StartedWhileSettlingWorkflow extends TestBaseWorkflow {
  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    const first = ci.runner({ name: 'first', command: 'run first' });
    const sibling = ci.runner({ name: 'sibling', command: 'run sibling' });
    await Promise.all([
      first.then(() => ci.runner({ name: 'later', command: 'run later' })),
      sibling,
    ]);
  }
}

class ConfigurableWorkflow extends TestBaseWorkflow {
  runnerConfig: RunnerConfig = {};

  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    await ci.runner({
      name: 'configured',
      command: 'run configured',
      config: this.runnerConfig,
    });
  }
}

class CheckoutWorkflow extends CIWorkflow<CloudflareArtifacts> {
  checkoutResult: CiRunnerResult | undefined;

  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    this.checkoutResult = await ci.checkout();
  }
}

class CacheKeyWorkflow extends CIWorkflow<CloudflareArtifacts> {
  resolver = vi.fn().mockResolvedValue('resolved-key');

  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    const source = {
      id: 'source-backup',
      path: '/workspace',
      identity: 'source-identity',
    };
    await ci.runner({
      name: 'cache-key-runner',
      command: 'true',
      outputs: [{ path: 'dist' }],
      key: async (ctx) =>
        ctx.hash(
          'configuration-key',
          source,
          await this.resolver(),
          await ctx.fileHash(['package.json'])
        ),
    });
  }
}

class ArtifactsWorkflow extends TestBaseWorkflow {
  pipeline = vi.fn<
    (
      event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
      step: WorkflowStep,
      ci: CiContext
    ) => Promise<void>
  >(() => Promise.resolve());
}

const event = {
  instanceId: 'instance-1',
  workflowName: 'test-ci',
  timestamp: new Date('2026-07-14T00:00:00.000Z'),
  payload: {
    provider: 'cloudflare-artifacts',
    providerData: { namespace: 'cloudflare' },
    event: { type: 'push' },
    remote: 'cloudflare',
    owner: 'cloudflare',
    repo: 'example',
    sha: '1234567890abcdef1234567890abcdef12345678',
    trigger: 'push',
    ref: 'refs/heads/feature',
    branch: 'feature',
    actor: 'octocat',
  },
} satisfies WorkflowEvent<CiParams<CloudflareArtifacts>>;

describe('CIWorkflow ci.runner', () => {
  beforeEach(() => {
    mocks.runCiStep.mockReset();
  });

  it('passes explicit outputs and inputs through Workflow steps', async () => {
    mocks.runCiStep.mockImplementation((_env, { label }: { label: string }) =>
      Promise.resolve({
        exitCode: 0,
        logs: { stdout: `${label} ok`, stderr: '' },
        outputs:
          label === 'install'
            ? [
                {
                  id: 'deps',
                  path: '/workspace/node_modules',
                  identity: 'dependencies-identity',
                },
              ]
            : [
                {
                  id: 'dist',
                  path: '/workspace/apps/example/dist',
                  identity: 'dist-identity',
                },
              ],
        skipped: false,
      })
    );
    const env = fromPartial<Bindings>({});
    const workflow = new TestWorkflow(fromPartial<ExecutionContext>({}), env);
    const step = immediateWorkflowStep();

    await expect(workflow.run(event, step)).resolves.toEqual({
      conclusion: 'success',
    });

    expect(mocks.runCiStep).toHaveBeenCalledTimes(2);
    expect(step.do).toHaveBeenNthCalledWith(
      1,
      'install',
      {
        retries: { limit: 2, delay: 30_000, backoff: 'linear' },
        timeout: 720_000,
      },
      expect.any(Function)
    );
    expect(mocks.runCiStep).toHaveBeenNthCalledWith(
      1,
      env,
      expect.objectContaining({
        label: 'install',
        inputs: undefined,
        outputs: [{ path: 'node_modules' }],
        key: 'dependencies-key',
      })
    );
    expect(mocks.runCiStep).toHaveBeenNthCalledWith(
      2,
      env,
      expect.objectContaining({
        label: 'build',
        cwd: 'apps/example',
        env: { NODE_ENV: 'production' },
        inputs: [
          {
            id: 'deps',
            path: '/workspace/node_modules',
            identity: 'dependencies-identity',
          },
        ],
        outputs: [{ path: 'apps/example/dist' }],
        key: 'production',
        commandTimeoutMs: 240_000,
        outputTtlSeconds: 604_800,
      })
    );
    expect(step.do).toHaveBeenNthCalledWith(
      2,
      'build',
      {
        retries: { limit: 1, delay: 1_000 },
        timeout: 300_000,
      },
      expect.any(Function)
    );
    expect(workflow.nativeStep).toBe(step);
    expect(workflow.installResult).toEqual({
      exitCode: 0,
      logs: { stdout: 'install ok', stderr: '' },
      outputs: [
        {
          id: 'deps',
          path: '/workspace/node_modules',
          identity: 'dependencies-identity',
        },
      ],
      skipped: false,
    });
    expect(workflow.installResult).not.toHaveProperty('runner');
  });

  it('passes a result handle explicitly to a later runner', async () => {
    mocks.runCiStep.mockImplementation((_env, { label }: { label: string }) =>
      Promise.resolve({
        exitCode: 0,
        logs: { stdout: '', stderr: '' },
        outputs:
          label === 'first'
            ? [
                {
                  id: 'first-output',
                  path: '/workspace',
                  identity: 'first-identity',
                },
              ]
            : [],
        skipped: false,
      })
    );
    const workflow = new DataflowWorkflow(
      fromPartial<ExecutionContext>({}),
      fromPartial<Bindings>({})
    );

    await workflow.run(event, immediateWorkflowStep());

    expect(workflow.firstResult).toMatchObject({
      outputs: [
        {
          id: 'first-output',
          path: '/workspace',
          identity: 'first-identity',
        },
      ],
      skipped: false,
    });
    expect(mocks.runCiStep).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        label: 'second',
        inputs: [
          {
            id: 'first-output',
            path: '/workspace',
            identity: 'first-identity',
          },
        ],
        outputs: [],
      })
    );
  });

  it('does not start downstream runners after a failed command', async () => {
    mocks.runCiStep.mockRejectedValue(new Error('install failed'));
    const workflow = new TestWorkflow(
      fromPartial<ExecutionContext>({}),
      fromPartial<Bindings>({})
    );
    const step = fromPartial<WorkflowStep>({
      do: vi.fn(
        async (
          _label: string,
          _config: unknown,
          callback: (context: { attempt: number }) => Promise<unknown>
        ) => callback({ attempt: 1 })
      ),
    });

    const failure = await workflow.run(event, step).catch((error) => error);

    expect(failure).toBeInstanceOf(CiRunnerFailure);
    expect(failure).toMatchObject({
      output: 'install failed',
      runner: {
        name: 'install',
        command: 'bun install --frozen-lockfile',
      },
      inputs: [],
      diagnostics: {
        failures: [
          {
            runner: {
              name: 'install',
              command: 'bun install --frozen-lockfile',
            },
            output: 'install failed',
          },
        ],
        runners: [
          {
            name: 'install',
            command: 'bun install --frozen-lockfile',
          },
        ],
      },
    });
    expect(mocks.runCiStep).toHaveBeenCalledOnce();
  });

  it('records the failed runner inputs for recovery', async () => {
    const source = {
      id: 'source-output',
      path: '/workspace',
      identity: 'source-identity',
    };
    mocks.runCiStep.mockImplementation((_env, { label }: { label: string }) =>
      label === 'first'
        ? Promise.resolve({
            exitCode: 0,
            logs: { stdout: '', stderr: '' },
            outputs: [source],
            skipped: false,
          })
        : Promise.reject(new Error('second failed'))
    );
    const workflow = new DataflowWorkflow(
      fromPartial<ExecutionContext>({}),
      fromPartial<Bindings>({})
    );

    const failure = await workflow
      .run(event, immediateWorkflowStep())
      .catch((error) => error);

    expect(failure).toMatchObject({
      runner: { name: 'second', command: 'test -f first' },
      inputs: [source],
      output: 'second failed',
    });
  });

  it('reports parallel failures in declaration order', async () => {
    const first = deferred<never>();
    const second = deferred<never>();
    mocks.runCiStep.mockImplementation((_env, { label }: { label: string }) =>
      label === 'first' ? first.promise : second.promise
    );
    const workflow = new ParallelWorkflow(
      fromPartial<ExecutionContext>({}),
      fromPartial<Bindings>({})
    );
    const running = workflow.run(event, immediateWorkflowStep());
    await vi.waitFor(() => expect(mocks.runCiStep).toHaveBeenCalledTimes(2));

    second.reject(new Error('second failed first'));
    first.reject(new Error('first failed second'));
    const failure = await running.catch((error) => error);

    expect(failure).toMatchObject({
      runner: { name: 'first', command: 'run first' },
      output: 'first failed second',
      diagnostics: {
        failures: [
          {
            runner: { name: 'first', command: 'run first' },
            output: 'first failed second',
          },
          {
            runner: { name: 'second', command: 'run second' },
            output: 'second failed first',
          },
        ],
        runners: [
          { name: 'first', command: 'run first' },
          { name: 'second', command: 'run second' },
        ],
      },
    });
  });

  it('includes a later failure started while siblings settle', async () => {
    const first = deferred<ReturnType<typeof successfulStep>>();
    mocks.runCiStep.mockImplementation((_env, { label }: { label: string }) => {
      if (label === 'first') {
        return first.promise;
      }
      return Promise.reject(new Error(`${label} failed`));
    });
    const workflow = new StartedWhileSettlingWorkflow(
      fromPartial<ExecutionContext>({}),
      fromPartial<Bindings>({})
    );
    const running = workflow.run(event, immediateWorkflowStep());
    await vi.waitFor(() => expect(mocks.runCiStep).toHaveBeenCalledTimes(2));

    first.resolve(successfulStep());
    const failure = await running.catch((error) => error);

    expect(mocks.runCiStep).toHaveBeenCalledTimes(3);
    expect(failure).toMatchObject({
      runner: { name: 'sibling', command: 'run sibling' },
      diagnostics: {
        failures: [
          {
            runner: { name: 'sibling', command: 'run sibling' },
            output: 'sibling failed',
          },
          {
            runner: { name: 'later', command: 'run later' },
            output: 'later failed',
          },
        ],
        runners: [
          { name: 'first', command: 'run first' },
          { name: 'sibling', command: 'run sibling' },
          { name: 'later', command: 'run later' },
        ],
      },
    });
  });

  it.each([
    [
      'command timeout above the Workflow limit',
      { timeout: 30_000, commandTimeoutMs: 20_001 },
      'config.commandTimeoutMs must not exceed 20000ms',
    ],
    [
      'zero output retention',
      { outputRetentionSeconds: 0 },
      'config.outputRetentionSeconds must be positive',
    ],
    [
      'non-finite command timeout',
      { commandTimeoutMs: Number.POSITIVE_INFINITY },
      'config.commandTimeoutMs must be positive',
    ],
    [
      'zero Workflow timeout',
      { timeout: 0 },
      'config.timeout must be positive',
    ],
    [
      'non-finite Workflow timeout',
      { timeout: Number.POSITIVE_INFINITY },
      'config.timeout must be positive',
    ],
  ] satisfies Array<[string, RunnerConfig, string]>)(
    'rejects %s',
    async (_case, runnerConfig, message) => {
      const workflow = new ConfigurableWorkflow(
        fromPartial<ExecutionContext>({}),
        fromPartial<Bindings>({})
      );
      workflow.runnerConfig = runnerConfig;
      const step = immediateWorkflowStep();

      await expect(workflow.run(event, step)).rejects.toThrow(message);
      expect(step.do).not.toHaveBeenCalled();
    }
  );

  it('checks out source through the provider as a normal runner result', async () => {
    const source = {
      id: 'source-backup',
      path: '/workspace',
      identity: 'source-identity',
    };
    mocks.runCiStep.mockResolvedValue({
      exitCode: 0,
      logs: { stdout: '', stderr: '' },
      outputs: [source],
      skipped: false,
    });
    const createToken = vi.fn().mockResolvedValue({
      id: 'token-id',
      plaintext: 'read-token',
    });
    const revokeToken = vi.fn().mockResolvedValue(true);
    const env = fromPartial<Bindings>({
      ARTIFACTS: {
        get: vi.fn().mockResolvedValue({
          info: vi.fn().mockResolvedValue({
            remote: 'https://artifacts.example/repo.git',
          }),
          createToken,
          revokeToken,
        }),
      },
      CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    });
    const workflow = new CheckoutWorkflow(
      fromPartial<ExecutionContext>({}),
      env
    );

    await workflow.run(event, immediateWorkflowStep());

    expect(workflow.checkoutResult).toEqual({
      exitCode: 0,
      logs: { stdout: '', stderr: '' },
      outputs: [source],
      skipped: false,
    });
    expect(createToken).toHaveBeenCalledWith('read', 3600);
    expect(revokeToken).toHaveBeenCalledWith('token-id');
    expect(mocks.runCiStep).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        command: expect.stringContaining('git init -q .'),
        env: {
          SOURCE_CONTROL_REMOTE: 'https://artifacts.example/repo.git',
          SOURCE_CONTROL_REVISION: event.payload.sha,
          SOURCE_CONTROL_TOKEN: 'read-token',
        },
        key: event.payload.sha,
        outputs: [{ path: './' }],
      })
    );
  });

  it('resolves an anonymous cache-key function inside the runner step', async () => {
    mocks.runCiStep.mockResolvedValue(successfulStep());
    const workflow = new CacheKeyWorkflow(
      fromPartial<ExecutionContext>({}),
      fromPartial<Bindings>({
        CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
        ARTIFACTS: {
          get: vi.fn().mockResolvedValue({
            readCommit: vi.fn().mockResolvedValue({ treeHash: 'root-tree' }),
            readTree: vi.fn().mockResolvedValue([
              {
                name: 'package.json',
                mode: '100644',
                hash: 'package-hash',
                type: 'blob',
              },
            ]),
          }),
        },
      })
    );
    const step = immediateWorkflowStep();

    await workflow.run(event, step);

    expect(workflow.resolver).toHaveBeenCalledOnce();
    expect(step.do).toHaveBeenCalledOnce();
    expect(step.do).toHaveBeenCalledWith(
      'cache-key-runner',
      {
        retries: { limit: 2, delay: 30_000, backoff: 'linear' },
        timeout: 720_000,
      },
      expect.any(Function)
    );
    expect(mocks.runCiStep).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ key: expect.stringMatching(/^[a-f\d]{64}$/) })
    );
  });

  it('reports cache-key resolver failures as runner failures', async () => {
    const workflow = new CacheKeyWorkflow(
      fromPartial<ExecutionContext>({}),
      fromPartial<Bindings>({
        ARTIFACTS: {
          get: vi.fn().mockResolvedValue({
            info: vi.fn().mockResolvedValue({
              remote: 'https://artifacts.example/repo.git',
            }),
            readCommit: vi.fn(),
            readTree: vi.fn(),
          }),
        },
      })
    );
    workflow.resolver.mockRejectedValue(new Error('Artifacts unavailable'));

    const failure = await workflow
      .run(event, immediateWorkflowStep())
      .catch((error) => error);

    expect(failure).toBeInstanceOf(CiRunnerFailure);
    expect(failure).toMatchObject({
      runner: { name: 'cache-key-runner', command: 'true' },
      output: 'Artifacts unavailable',
    });
    expect(mocks.runCiStep).not.toHaveBeenCalled();
  });

  it('normalizes direct Artifacts trigger payloads before running a pipeline', async () => {
    const workflow = new ArtifactsWorkflow(
      fromPartial<ExecutionContext>({}),
      artifactsEnv()
    );
    const directEvent = {
      instanceId: 'instance-1',
      workflowName: 'test-ci',
      timestamp: new Date('2026-07-30T17:27:44.000Z'),
      payload: {
        id: '3d5fae4d-9825-44b9-ae30-7c4eab596465',
        type: 'cf.artifacts.repo.pushed',
        source: { namespace: 'default', repoName: 'test11' },
        payload: {
          ref: 'refs/heads/main',
          before: 'e8e2cf765c0615667bd605029b17b68790654618',
          after: '5b79411a347bed32dc41f3c3d68e148db9d3a676',
          commits: [
            {
              id: '5b79411a347bed32dc41f3c3d68e148db9d3a676',
              message: 'ship it',
              author: { name: 'git-ai', email: 'git-ai@local' },
            },
          ],
        },
      },
    } satisfies WorkflowEvent<
      Parameters<ArtifactsWorkflow['run']>[0]['payload']
    >;

    await expect(
      workflow.run(directEvent, fromPartial<WorkflowStep>({}))
    ).resolves.toEqual({ conclusion: 'success' });
    expect(workflow.pipeline).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          provider: 'cloudflare-artifacts',
          owner: 'default',
          repo: 'test11',
          ref: 'refs/heads/main',
        }),
      }),
      expect.anything(),
      expect.anything()
    );
  });

  it('ignores unsupported direct Artifacts refs', async () => {
    const workflow = new ArtifactsWorkflow(
      fromPartial<ExecutionContext>({}),
      artifactsEnv()
    );
    const notesEvent = {
      instanceId: 'instance-1',
      workflowName: 'test-ci',
      timestamp: new Date('2026-07-30T17:27:44.000Z'),
      payload: {
        id: '3d5fae4d-9825-44b9-ae30-7c4eab596465',
        type: 'cf.artifacts.repo.pushed',
        source: { namespace: 'default', repoName: 'test11' },
        payload: {
          ref: 'refs/notes/ai',
          before: 'before',
          after: 'after',
          commits: [],
        },
      },
    } satisfies WorkflowEvent<
      Parameters<ArtifactsWorkflow['run']>[0]['payload']
    >;

    await expect(
      workflow.run(notesEvent, fromPartial<WorkflowStep>({}))
    ).resolves.toEqual({ conclusion: 'success' });
    expect(workflow.pipeline).not.toHaveBeenCalled();
  });
});

function artifactsEnv() {
  return fromPartial<Bindings>({
    ARTIFACTS: {} as Artifacts,
    CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  });
}

function immediateWorkflowStep() {
  return fromPartial<WorkflowStep>({
    do: vi.fn(
      async (
        _label: string,
        _config: unknown,
        callback: (context: { attempt: number }) => Promise<unknown>
      ) => callback({ attempt: 1 })
    ),
  });
}

function successfulStep() {
  return {
    exitCode: 0,
    logs: { stdout: '', stderr: '' },
    outputs: [],
    skipped: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
