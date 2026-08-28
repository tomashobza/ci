import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Bindings } from '../env';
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

    const result = await runCiStep(fromPartial<Bindings>({}), {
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
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });

  it('regenerates and publishes the complete output set after a miss', async () => {
    mocks.run.mockResolvedValue(
      successfulRun([
        output('new-dist', '/workspace/dist'),
        output('new-types', '/workspace/generated-types'),
      ])
    );
    const source = output('source', '/workspace');

    const result = await runCiStep(fromPartial<Bindings>({}), {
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
  });

  it('always executes a step with no key and no outputs', async () => {
    mocks.run.mockResolvedValue(successfulRun([]));

    const result = await runCiStep(fromPartial<Bindings>({}), {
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
    const unkeyed = {
      ...input,
      outputs: [{ path: 'dist' }],
      key: undefined,
    };

    const first = await runCiStep(fromPartial<Bindings>({}), unkeyed);
    const second = await runCiStep(fromPartial<Bindings>({}), unkeyed);

    expect(first.outputs[0]!.identity).not.toBe(second.outputs[0]!.identity);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.resolveStepCacheKey).not.toHaveBeenCalled();
    expect(mocks.lookupStepOutputCache).not.toHaveBeenCalled();
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });

  it('caches successful completion for a keyed outputless step', async () => {
    mocks.run.mockResolvedValue(successfulRun([]));
    const keyed = { ...input, outputs: [], key: 'integration-key' };

    const first = await runCiStep(fromPartial<Bindings>({}), keyed);
    mocks.lookupStepOutputCache.mockResolvedValue({
      status: 'hit',
      outputs: [],
    });
    const second = await runCiStep(fromPartial<Bindings>({}), keyed);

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

  it('rejects a blank resolved key', async () => {
    await expect(
      runCiStep(fromPartial<Bindings>({}), { ...input, key: '   ' })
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
    mocks.run.mockResolvedValue(
      successfulRun([output('generated-dist', '/workspace/dist')])
    );
    const oneOutput = { ...input, outputs: [{ path: 'dist' }] };

    const first = await runCiStep(fromPartial<Bindings>({}), oneOutput);
    const second = await runCiStep(fromPartial<Bindings>({}), {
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
    mocks.run.mockResolvedValue(
      successfulRun([
        output('dist', '/workspace/dist'),
        output('types', '/workspace/generated-types'),
      ])
    );

    await runCiStep(
      fromPartial<Bindings>({
        CLOUDFLARE_DEPLOY_API_TOKEN: 'deployment-token',
      }),
      {
        ...input,
        cloudflareCredentials: { accountId: 'deployment-account' },
      }
    );

    expect(mocks.run).toHaveBeenCalledWith(
      expect.objectContaining({
        extraEnv: {
          CLOUDFLARE_ACCOUNT_ID: 'deployment-account',
          CLOUDFLARE_API_TOKEN: 'deployment-token',
        },
      })
    );
  });

  it('requires a deployment token when credentials are requested', async () => {
    await expect(
      runCiStep(fromPartial<Bindings>({}), {
        ...input,
        cloudflareCredentials: true,
      })
    ).rejects.toThrow(
      'runner(build): missing CLOUDFLARE_DEPLOY_API_TOKEN secret'
    );
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('rejects malformed deployment credentials before execution', async () => {
    await expect(
      runCiStep(fromPartial<Bindings>({}), {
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

    await expect(runCiStep(fromPartial<Bindings>({}), input)).rejects.toThrow(
      'build did not produce its declared outputs'
    );
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });

  it('rejects generated outputs at unexpected paths', async () => {
    mocks.run.mockResolvedValue(
      successfulRun([
        output('dist', '/workspace/wrong'),
        output('types', '/workspace/generated-types'),
      ])
    );

    await expect(runCiStep(fromPartial<Bindings>({}), input)).rejects.toThrow(
      'build produced outputs at unexpected paths'
    );
    expect(mocks.publishStepOutputCache).not.toHaveBeenCalled();
  });

  it('redacts environment values and publishes nothing after failure', async () => {
    mocks.run.mockResolvedValue({
      exitCode: 1,
      logs: { stdout: '', stderr: 'token=super-secret' },
      preview: { stdout: '', stderr: 'token=super-secret' },
      outputs: [],
    });

    const failure = await runCiStep(fromPartial<Bindings>({}), {
      ...input,
      env: { API_TOKEN: 'super-secret' },
    }).catch((error) => error);

    expect(failure.message).toContain('token=[REDACTED]');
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

const input = {
  provider: 'cloudflare-artifacts',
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
