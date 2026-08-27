import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Bindings } from '../env';
import type { CloudflareArtifacts } from '../pipeline';
import type { SourceControlProvider } from '../source-control';
import type { SourceControlAdapter } from '../source-control-adapter';
import type { OutputHandle } from './output';

const mocks = vi.hoisted(() => ({
  lookupStepOutputCache: vi.fn(),
  publishStepOutputCache: vi.fn(),
  resolveStepCacheKey: vi.fn(),
  run: vi.fn(),
}));

vi.mock('./runners/sandbox', () => ({
  SandboxRunner: class {
    run = mocks.run;
  },
}));

vi.mock('./cache', () => ({
  lookupStepOutputCache: mocks.lookupStepOutputCache,
  publishStepOutputCache: mocks.publishStepOutputCache,
  resolveStepCacheKey: mocks.resolveStepCacheKey,
}));

import { runCiStep } from './capabilities';

describe('runCiStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveStepCacheKey.mockResolvedValue('step-key');
    mocks.lookupStepOutputCache.mockResolvedValue({ status: 'miss' });
    mocks.publishStepOutputCache.mockResolvedValue(undefined);
  });

  it('skips execution and returns separate ordered handles on a manifest hit', async () => {
    const outputs = [
      output('dist', '/workspace/dist'),
      output('types', '/workspace/generated-types'),
    ];
    mocks.lookupStepOutputCache.mockResolvedValue({
      status: 'hit',
      outputs,
    });
    const { adapter, provider, succeed } = sourceControl();

    const result = await runCiStep(fromPartial<Bindings>({}), adapter, {
      ...input,
      env: { TOKEN: 'rotating-secret', NODE_ENV: 'production' },
    });

    expect(result).toEqual({
      exitCode: 0,
      logs: { stdout: 'cache hit: reusing 2 outputs', stderr: '' },
      outputs,
      skipped: true,
    });
    expect(mocks.resolveStepCacheKey).toHaveBeenCalledWith({
      repository: 'cloudflare-artifacts:cloudflare/example',
      label: 'build',
      command: 'npm run build',
      cwd: undefined,
      envNames: ['TOKEN', 'NODE_ENV'],
      outputPaths: ['dist', 'generated-types'],
      key: 'caller-key',
    });
    expect(mocks.lookupStepOutputCache).toHaveBeenCalledOnce();
    expect(mocks.lookupStepOutputCache).toHaveBeenCalledWith(
      expect.anything(),
      {
        key: 'step-key',
        label: 'build',
        outputPaths: ['dist', 'generated-types'],
      }
    );
    expect(provider.getSourceCheckout).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
    expect(succeed).toHaveBeenCalledWith(
      expect.objectContaining({ cacheHit: true })
    );
  });

  it('regenerates and publishes the complete output set after a miss', async () => {
    const generated = [
      output('new-dist', '/workspace/dist'),
      output('new-types', '/workspace/generated-types'),
    ];
    mocks.run.mockResolvedValue(successfulRun(generated));
    const { adapter, succeed } = sourceControl();
    const source = output('source', '/workspace');

    const result = await runCiStep(fromPartial<Bindings>({}), adapter, {
      ...input,
      inputs: [source],
    });

    expect(result).toMatchObject({
      outputs: [
        {
          id: 'new-dist',
          path: '/workspace/dist',
          identity: expect.any(String),
        },
        {
          id: 'new-types',
          path: '/workspace/generated-types',
          identity: expect.any(String),
        },
      ],
      skipped: false,
    });
    expect(mocks.run).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: [source],
        outputPaths: ['dist', 'generated-types'],
      })
    );
    expect(mocks.publishStepOutputCache).toHaveBeenCalledOnce();
    expect(mocks.publishStepOutputCache).toHaveBeenCalledWith(
      expect.anything(),
      {
        key: 'step-key',
        label: 'build',
        outputs: result.outputs,
        producedBySha: 'abc123',
        ttlSeconds: 30 * 24 * 60 * 60,
      }
    );
    expect(succeed).toHaveBeenCalledWith(
      expect.objectContaining({ cacheHit: false })
    );
  });

  it('always executes a step with no outputs and creates no cache entry', async () => {
    mocks.run.mockResolvedValue(successfulRun([]));
    const { adapter } = sourceControl();

    const result = await runCiStep(fromPartial<Bindings>({}), adapter, {
      ...input,
      outputs: [],
      key: undefined,
    });

    expect(result).toMatchObject({ outputs: [], skipped: false });
    expect(mocks.resolveStepCacheKey).not.toHaveBeenCalled();
    expect(mocks.lookupStepOutputCache).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledWith(
      expect.objectContaining({ outputPaths: [] })
    );
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });

  it('runs unkeyed output producers every time without publishing', async () => {
    mocks.run
      .mockResolvedValueOnce(
        successfulRun([output('first-dist', '/workspace/dist')])
      )
      .mockResolvedValueOnce(
        successfulRun([output('second-dist', '/workspace/dist')])
      );
    const { adapter } = sourceControl();
    const unkeyed = {
      ...input,
      outputs: [{ path: 'dist' }],
      key: undefined,
    };

    const first = await runCiStep(fromPartial<Bindings>({}), adapter, unkeyed);
    const second = await runCiStep(fromPartial<Bindings>({}), adapter, unkeyed);

    expect(first.outputs[0]!.identity).not.toBe(second.outputs[0]!.identity);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.resolveStepCacheKey).not.toHaveBeenCalled();
    expect(mocks.lookupStepOutputCache).not.toHaveBeenCalled();
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });

  it('caches successful completion for a keyed outputless step', async () => {
    mocks.run.mockResolvedValue(successfulRun([]));
    const { adapter } = sourceControl();
    const keyed = { ...input, outputs: [], key: 'integration-key' };

    const first = await runCiStep(fromPartial<Bindings>({}), adapter, keyed);
    mocks.lookupStepOutputCache.mockResolvedValue({
      status: 'hit',
      outputs: [],
    });
    const second = await runCiStep(fromPartial<Bindings>({}), adapter, keyed);

    expect(first).toMatchObject({ outputs: [], skipped: false });
    expect(second).toMatchObject({
      logs: { stdout: 'cache hit: step skipped', stderr: '' },
      outputs: [],
      skipped: true,
    });
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.publishStepOutputCache).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ outputs: [], ttlSeconds: 30 * 24 * 60 * 60 })
    );
  });

  it('rejects a blank configured key', async () => {
    const { adapter } = sourceControl();

    await expect(
      runCiStep(fromPartial<Bindings>({}), adapter, {
        ...input,
        key: '   ',
      })
    ).rejects.toThrow('key must not be empty');
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('reuses a manifest published by an earlier workflow on another ref', async () => {
    let stored: OutputHandle[] | undefined;
    mocks.lookupStepOutputCache.mockImplementation(() =>
      Promise.resolve(
        stored ? { status: 'hit', outputs: stored } : { status: 'miss' }
      )
    );
    mocks.publishStepOutputCache.mockImplementation((_env, { outputs }) => {
      stored = outputs;
      return Promise.resolve();
    });
    const generated = [output('generated-dist', '/workspace/dist')];
    mocks.run.mockResolvedValue(successfulRun(generated));
    const { adapter } = sourceControl();
    const oneOutput = {
      ...input,
      outputs: [{ path: 'dist' }],
    };

    const first = await runCiStep(
      fromPartial<Bindings>({}),
      adapter,
      oneOutput
    );
    const second = await runCiStep(fromPartial<Bindings>({}), adapter, {
      ...oneOutput,
      source: {
        ...oneOutput.source,
        ref: 'refs/heads/feature',
        sha: 'def456',
      },
    });

    expect(first.skipped).toBe(false);
    expect(second).toMatchObject({ outputs: first.outputs, skipped: true });
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it('injects requested deployment credentials', async () => {
    const generated = [
      output('dist', '/workspace/dist'),
      output('types', '/workspace/generated-types'),
    ];
    mocks.run.mockResolvedValue(successfulRun(generated));
    const { adapter } = sourceControl();

    await runCiStep(
      fromPartial<Bindings>({
        CLOUDFLARE_DEPLOY_API_TOKEN: 'deploy-token',
        CLOUDFLARE_ACCOUNT_ID: 'ci-host-account',
      }),
      adapter,
      {
        ...input,
        cloudflareCredentials: { accountId: 'deployment-account' },
      }
    );

    expect(mocks.run).toHaveBeenCalledWith(
      expect.objectContaining({
        extraEnv: {
          CLOUDFLARE_ACCOUNT_ID: 'deployment-account',
          CLOUDFLARE_API_TOKEN: 'deploy-token',
        },
      })
    );
  });

  it('requires a deployment API token when credentials are requested', async () => {
    const { adapter } = sourceControl();

    await expect(
      runCiStep(fromPartial<Bindings>({}), adapter, {
        ...input,
        cloudflareCredentials: true,
      })
    ).rejects.toThrow(
      'runner(build): missing CLOUDFLARE_DEPLOY_API_TOKEN secret'
    );
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('rejects malformed deployment credentials before execution', async () => {
    const { adapter } = sourceControl();

    await expect(
      runCiStep(fromPartial<Bindings>({}), adapter, {
        ...input,
        cloudflareCredentials: 'invalid' as never,
      })
    ).rejects.toThrow(
      'runner(build): cloudflareCredentials must be true or contain an accountId'
    );
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('rejects a successful sandbox result without declared outputs', async () => {
    mocks.run.mockResolvedValue({
      exitCode: 0,
      logs: { stdout: 'ok', stderr: '' },
      preview: { stdout: 'ok', stderr: '' },
    });
    const { adapter, fail } = sourceControl();

    await expect(
      runCiStep(fromPartial<Bindings>({}), adapter, input)
    ).rejects.toThrow('build did not produce its declared outputs');
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
  });

  it('rejects generated outputs at unexpected paths', async () => {
    mocks.run.mockResolvedValue(
      successfulRun([
        output('dist', '/workspace/wrong'),
        output('types', '/workspace/generated-types'),
      ])
    );
    const { adapter } = sourceControl();

    await expect(
      runCiStep(fromPartial<Bindings>({}), adapter, input)
    ).rejects.toThrow('build produced outputs at unexpected paths');
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });

  it('redacts environment values and publishes nothing after failure', async () => {
    mocks.run.mockResolvedValue({
      exitCode: 1,
      logs: { stdout: '', stderr: 'token=super-secret' },
      preview: { stdout: '', stderr: 'token=super-secret' },
      outputs: [],
    });
    const { adapter, fail } = sourceControl();

    const failure = await runCiStep(fromPartial<Bindings>({}), adapter, {
      ...input,
      env: { API_TOKEN: 'super-secret' },
    }).catch((error) => error);

    expect(failure.message).toContain('token=[REDACTED]');
    expect(JSON.stringify(fail.mock.calls)).not.toContain('super-secret');
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });
});

function output(id: string, path: string): OutputHandle {
  return { id, path, identity: `${id}-identity` };
}

function successfulRun(outputs: OutputHandle[]) {
  return {
    exitCode: 0,
    logs: { stdout: 'ok', stderr: '' },
    preview: { stdout: 'ok', stderr: '' },
    outputs: outputs.map(({ identity: _identity, ...captured }) => captured),
  };
}

function sourceControl() {
  const succeed = vi.fn().mockResolvedValue(undefined);
  const fail = vi.fn().mockResolvedValue(undefined);
  const provider = fromPartial<SourceControlProvider<CloudflareArtifacts>>({
    getSourceCheckout: vi.fn().mockResolvedValue({
      kind: 'archive',
      url: 'https://example.com/source',
    }),
    startStepNotification: vi.fn().mockResolvedValue({ succeed, fail }),
  });
  const adapter = fromPartial<SourceControlAdapter<CloudflareArtifacts>>({
    id: 'cloudflare-artifacts',
    repository: { owner: 'cloudflare', repo: 'example' },
    create: () => provider,
    accepts: () => true,
    assertSource: () => undefined,
  });
  return { adapter, provider, fail, succeed };
}

const input = {
  provider: 'cloudflare-artifacts',
  providerData: { namespace: 'cloudflare' },
  source: {
    owner: 'cloudflare',
    repo: 'example',
    ref: 'refs/heads/main',
    sha: 'abc123',
  },
  instanceId: 'workflow-1',
  label: 'build',
  command: 'npm run build',
  outputs: [{ path: 'dist' }, { path: 'generated-types' }],
  key: 'caller-key',
};
