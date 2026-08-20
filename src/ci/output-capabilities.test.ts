import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Bindings } from '../env';
import type { CloudflareArtifacts } from '../pipeline';
import type { SourceControlProvider } from '../source-control';
import type { SourceControlAdapter } from '../source-control-adapter';
import type { OutputHandle } from './output';

const mocks = vi.hoisted(() => ({
  lookupOutputCache: vi.fn(),
  lookupSnapshotCache: vi.fn(),
  publishOutputCache: vi.fn(),
  publishSnapshotCache: vi.fn(),
  resolveCacheKey: vi.fn(),
  resolveOutputCacheKey: vi.fn(),
  run: vi.fn(),
}));

vi.mock('./runners/sandbox', () => ({
  SandboxRunner: class {
    run = mocks.run;
  },
}));

vi.mock('./cache', () => ({
  lookupOutputCache: mocks.lookupOutputCache,
  lookupSnapshotCache: mocks.lookupSnapshotCache,
  normalizeOutputFilePaths: (_label: string, files: string[]) => files,
  publishOutputCache: mocks.publishOutputCache,
  publishSnapshotCache: mocks.publishSnapshotCache,
  resolveCacheKey: mocks.resolveCacheKey,
  resolveOutputCacheKey: mocks.resolveOutputCacheKey,
}));

import { runOutputStep } from './capabilities';

describe('runOutputStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveOutputCacheKey.mockImplementation(({ path }) =>
      Promise.resolve(`output-key:${path}`)
    );
    mocks.lookupOutputCache.mockResolvedValue({ status: 'miss' });
    mocks.publishOutputCache.mockResolvedValue(undefined);
  });

  it('skips execution and returns ordered handles when every output hits', async () => {
    const source = output('source', '/workspace');
    const dependencies = output('dependencies', '/workspace/node_modules');
    mocks.lookupOutputCache
      .mockResolvedValueOnce({ status: 'hit', output: source })
      .mockResolvedValueOnce({ status: 'hit', output: dependencies });
    const { adapter, provider, succeed } = sourceControl();

    const result = await runOutputStep(fromPartial<Bindings>({}), adapter, {
      ...input,
      env: { TOKEN: 'rotating-secret', NODE_ENV: 'production' },
    });

    expect(result).toEqual({
      exitCode: 0,
      logs: { stdout: 'cache hit: reusing 2 outputs', stderr: '' },
      outputs: [source, dependencies],
      skipped: true,
    });
    expect(provider.listTreeBlobs).toHaveBeenCalledOnce();
    expect(provider.listTreeBlobs).toHaveBeenCalledWith(expect.anything(), [
      'package.json',
      'package-lock.json',
    ]);
    expect(mocks.resolveOutputCacheKey).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        repository: 'cloudflare-artifacts:cloudflare/example',
        label: 'install',
        command: 'npm ci',
        envNames: ['TOKEN', 'NODE_ENV'],
        path: 'node_modules',
        key: { files: ['package.json', 'package-lock.json'] },
        blobs: [
          { path: 'package.json', sha: 'package-hash' },
          { path: 'package-lock.json', sha: 'lock-hash' },
        ],
      })
    );
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.publishOutputCache).not.toHaveBeenCalled();
    expect(succeed).toHaveBeenCalledWith(
      expect.objectContaining({ cacheHit: true })
    );
  });

  it('regenerates and publishes every output after a partial hit', async () => {
    mocks.lookupOutputCache
      .mockResolvedValueOnce({
        status: 'hit',
        output: output('old-source', '/workspace'),
      })
      .mockResolvedValueOnce({ status: 'miss' });
    const generated = [
      output('new-source', '/workspace'),
      output('new-dependencies', '/workspace/node_modules'),
    ];
    mocks.run.mockResolvedValue(successfulRun(generated));
    const { adapter, succeed } = sourceControl();
    const sourceInput = output('input-source', '/workspace');

    const result = await runOutputStep(fromPartial<Bindings>({}), adapter, {
      ...input,
      inputs: [sourceInput],
    });

    expect(result).toMatchObject({ outputs: generated, skipped: false });
    expect(mocks.run).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: [sourceInput],
        outputPaths: ['./', 'node_modules'],
      })
    );
    expect(mocks.publishOutputCache).toHaveBeenCalledTimes(2);
    expect(mocks.publishOutputCache).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      {
        key: 'output-key:./',
        label: 'install',
        output: generated[0],
        producedBySha: 'abc123',
      }
    );
    expect(mocks.publishOutputCache).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      {
        key: 'output-key:node_modules',
        label: 'install',
        output: generated[1],
        producedBySha: 'abc123',
      }
    );
    expect(succeed).toHaveBeenCalledWith(
      expect.objectContaining({ cacheHit: false })
    );
  });

  it('always executes a step with no outputs and creates no cache entries', async () => {
    mocks.run.mockResolvedValue(successfulRun([]));
    const { adapter, provider } = sourceControl();

    const result = await runOutputStep(fromPartial<Bindings>({}), adapter, {
      ...input,
      outputs: [],
    });

    expect(result).toMatchObject({ outputs: [], skipped: false });
    expect(provider.listTreeBlobs).not.toHaveBeenCalled();
    expect(mocks.resolveOutputCacheKey).not.toHaveBeenCalled();
    expect(mocks.lookupOutputCache).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledWith(
      expect.objectContaining({ outputPaths: [] })
    );
    expect(mocks.publishOutputCache).not.toHaveBeenCalled();
  });

  it('reuses an output published by an earlier workflow on another ref', async () => {
    const stored = new Map<string, OutputHandle>();
    mocks.lookupOutputCache.mockImplementation((_env, { key }) =>
      Promise.resolve(
        stored.has(key)
          ? { status: 'hit', output: stored.get(key) }
          : { status: 'miss' }
      )
    );
    mocks.publishOutputCache.mockImplementation(
      (_env, { key, output: handle }) => {
        stored.set(key, handle);
        return Promise.resolve();
      }
    );
    const generated = output('generated-source', '/workspace');
    mocks.run.mockResolvedValue(successfulRun([generated]));
    const { adapter } = sourceControl();
    const oneOutput = { ...input, outputs: [input.outputs[0]!] };

    const first = await runOutputStep(
      fromPartial<Bindings>({}),
      adapter,
      oneOutput
    );
    const second = await runOutputStep(fromPartial<Bindings>({}), adapter, {
      ...oneOutput,
      cacheScope: 'refs/heads/feature',
      source: {
        ...oneOutput.source,
        ref: 'refs/heads/feature',
        sha: 'def456',
      },
    });

    expect(first.skipped).toBe(false);
    expect(second).toMatchObject({ outputs: [generated], skipped: true });
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it('fails closed when artifact blob hashes are unavailable', async () => {
    const { adapter, provider } = sourceControl();
    vi.mocked(provider.listTreeBlobs).mockResolvedValue(null);

    await expect(
      runOutputStep(fromPartial<Bindings>({}), adapter, input)
    ).rejects.toThrow('artifact blob hashes unavailable');
    expect(mocks.lookupOutputCache).not.toHaveBeenCalled();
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
      runOutputStep(fromPartial<Bindings>({}), adapter, input)
    ).rejects.toThrow('install did not produce its declared outputs');
    expect(mocks.publishOutputCache).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
  });

  it('does not publish outputs from a failed command', async () => {
    mocks.run.mockResolvedValue({
      exitCode: 1,
      logs: { stdout: '', stderr: 'failed' },
      preview: { stdout: '', stderr: 'failed' },
    });
    const { adapter, fail } = sourceControl();

    await expect(
      runOutputStep(fromPartial<Bindings>({}), adapter, input)
    ).rejects.toThrow('install failed with exit code 1');
    expect(mocks.publishOutputCache).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledOnce();
  });
});

function output(id: string, path: string): OutputHandle {
  return { id, path };
}

function successfulRun(outputs: OutputHandle[]) {
  return {
    exitCode: 0,
    logs: { stdout: 'ok', stderr: '' },
    preview: { stdout: 'ok', stderr: '' },
    outputs,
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
    listTreeBlobs: vi.fn().mockResolvedValue([
      { path: 'package.json', sha: 'package-hash' },
      { path: 'package-lock.json', sha: 'lock-hash' },
    ]),
    getStepCredentialEnv: vi.fn().mockResolvedValue({}),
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
  cacheScope: 'refs/heads/main',
  instanceId: 'workflow-1',
  label: 'install',
  command: 'npm ci',
  outputs: [
    { path: './', key: { value: 'abc123' } },
    {
      path: 'node_modules',
      key: { files: ['package.json', 'package-lock.json'] },
    },
  ],
};
