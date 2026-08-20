import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Bindings } from '../env';
import { matchSourceControlTreeBlobs } from '../source-control';
import {
  lookupOutputCache,
  lookupSnapshotCache,
  publishOutputCache,
  publishSnapshotCache,
  resolveCacheKey,
  resolveOutputCacheKey,
  type CacheKeyInput,
  type OutputCacheKeyInput,
} from './cache';

describe('resolveCacheKey', () => {
  it.each([
    ['command', { command: 'bun run build:prod' }],
    ['cwd', { cwd: 'packages/app' }],
    ['env', { env: { NODE_ENV: 'production' } }],
  ])('changes when %s changes', async (_field, change) => {
    expect(await resolveCacheKey({ ...input, ...change })).not.toBe(
      await resolveCacheKey(input)
    );
  });

  it('is independent of env insertion order', async () => {
    const first = await resolveCacheKey({
      ...input,
      env: { NODE_ENV: 'production', REGION: 'eu' },
    });
    const second = await resolveCacheKey({
      ...input,
      env: { REGION: 'eu', NODE_ENV: 'production' },
    });

    expect(first).toBe(second);
  });
});

describe('resolveOutputCacheKey', () => {
  const output = {
    repository: 'cloudflare-artifacts:cloudflare/example',
    label: 'install',
    command: 'npm ci',
    envNames: ['TOKEN'],
    path: 'node_modules',
    key: { value: 'lock-v1' },
  } satisfies OutputCacheKeyInput;

  it('is stable for equivalent output paths', async () => {
    await expect(
      resolveOutputCacheKey({ ...output, path: './node_modules/' })
    ).resolves.toBe(await resolveOutputCacheKey(output));
  });

  it.each([
    ['repository', { repository: 'cloudflare-artifacts:cloudflare/other' }],
    ['label', { label: 'install-production' }],
    ['command', { command: 'npm ci --omit=dev' }],
    ['cwd', { cwd: 'packages/app' }],
    ['environment variable names', { envNames: ['TOKEN', 'NODE_ENV'] }],
    ['path', { path: 'vendor' }],
    ['value', { key: { value: 'lock-v2' } }],
  ])('changes when %s changes', async (_field, change) => {
    expect(await resolveOutputCacheKey({ ...output, ...change })).not.toBe(
      await resolveOutputCacheKey(output)
    );
  });

  it('is stable for equivalent working directories', async () => {
    const first = await resolveOutputCacheKey({
      ...output,
      cwd: './packages/app/',
    });
    const second = await resolveOutputCacheKey({
      ...output,
      cwd: 'packages/app',
    });

    expect(first).toBe(second);
  });

  it('is independent of environment variable name order and duplicates', async () => {
    const first = await resolveOutputCacheKey({
      ...output,
      envNames: ['NODE_ENV', 'TOKEN', 'TOKEN'],
    });
    const second = await resolveOutputCacheKey({
      ...output,
      envNames: ['TOKEN', 'NODE_ENV'],
    });

    expect(first).toBe(second);
  });

  it('uses exact artifact blob hashes independent of input order', async () => {
    const first = await resolveOutputCacheKey({
      ...output,
      key: { files: ['package-lock.json', './package.json'] },
      blobs: [
        { path: 'unrelated.txt', sha: 'ignored' },
        { path: 'package.json', sha: 'package-hash' },
        { path: 'package-lock.json', sha: 'lock-hash' },
      ],
    });
    const second = await resolveOutputCacheKey({
      ...output,
      key: { files: ['package.json', 'package-lock.json'] },
      blobs: [
        { path: 'package-lock.json', sha: 'lock-hash' },
        { path: 'package.json', sha: 'package-hash' },
      ],
    });

    expect(first).toBe(second);
  });

  it('includes file paths as well as hashes', async () => {
    const packageKey = await resolveOutputCacheKey({
      ...output,
      key: { files: ['package.json'] },
      blobs: [{ path: 'package.json', sha: 'same-hash' }],
    });
    const lockKey = await resolveOutputCacheKey({
      ...output,
      key: { files: ['package-lock.json'] },
      blobs: [{ path: 'package-lock.json', sha: 'same-hash' }],
    });

    expect(packageKey).not.toBe(lockKey);
  });

  it('rejects empty, missing, and unavailable file hashes', async () => {
    await expect(
      resolveOutputCacheKey({ ...output, key: { files: [] }, blobs: [] })
    ).rejects.toThrow('files must not be empty');
    await expect(
      resolveOutputCacheKey({ ...output, key: { files: ['missing'] } })
    ).rejects.toThrow('artifact blob hashes unavailable');
    await expect(
      resolveOutputCacheKey({
        ...output,
        key: { files: ['missing'] },
        blobs: [],
      })
    ).rejects.toThrow('files not found: missing');
  });

  it.each(['', '/package.json', '../package.json', 'bad\0path'])(
    'rejects unsafe repository file %j',
    async (file) => {
      await expect(
        resolveOutputCacheKey({
          ...output,
          key: { files: [file] },
          blobs: [],
        })
      ).rejects.toThrow('repository-relative');
    }
  );
});

describe('output cache handles', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-31T00:00:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('returns a reusable nested output handle', async () => {
    const bucket = fakeBucket({
      pointer: {
        ...cachePointer,
        dir: '/workspace/node_modules',
        localBucket: true,
      },
    });

    await expect(
      lookupOutputCache(bindings(bucket), {
        key: 'output-key',
        label: 'install',
        path: 'node_modules',
      })
    ).resolves.toEqual({
      status: 'hit',
      output: {
        id: backupId,
        path: '/workspace/node_modules',
        localBucket: true,
      },
    });
  });

  it('misses when a pointer targets a different output path', async () => {
    const bucket = fakeBucket({ pointer: cachePointer });

    await expect(
      lookupOutputCache(bindings(bucket), {
        key: 'output-key',
        label: 'install',
        path: 'node_modules',
      })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('publishes an output handle for another workflow instance', async () => {
    const bucket = fakeBucket();

    await publishOutputCache(bindings(bucket), {
      key: 'output-key',
      label: 'install',
      output: {
        id: backupId,
        path: '/workspace/node_modules',
        localBucket: true,
      },
      producedBySha: 'commit-1',
    });

    expect(bucket.put).toHaveBeenCalledWith(
      'cache/output-key.json',
      JSON.stringify({
        backupId,
        dir: '/workspace/node_modules',
        localBucket: true,
        producedBySha: 'commit-1',
        createdAt: '2026-07-30T00:00:00.000Z',
      })
    );
  });
});

describe('matchSourceControlTreeBlobs', () => {
  const tree = [
    { path: 'index.ts', sha: 'root' },
    { path: 'src/index.ts', sha: 'nested' },
    { path: 'foo/bar.ts', sha: 'direct' },
    { path: 'foo/a/bar.ts', sha: 'deep' },
    { path: '?literal.ts', sha: 'literal' },
  ];

  it.each([
    [
      '**/*.ts',
      ['index.ts', 'src/index.ts', 'foo/bar.ts', 'foo/a/bar.ts', '?literal.ts'],
    ],
    ['foo/**/bar.ts', ['foo/bar.ts', 'foo/a/bar.ts']],
    ['src/*.ts', ['src/index.ts']],
    ['?literal.ts', ['?literal.ts']],
  ])('matches %s', (pattern, expected) => {
    expect(matchSourceControlTreeBlobs(tree, [pattern])).toEqual(
      tree.filter((entry) => expected.includes(entry.path))
    );
  });
});

describe('snapshot cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-31T00:00:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('misses when no pointer exists', async () => {
    const bucket = fakeBucket();

    await expect(
      lookupSnapshotCache(bindings(bucket), { key: 'key-1', label: 'build' })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.get).toHaveBeenCalledWith('cache/key-1.json');
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it.each([
    { backupId: 123 },
    { ...cachePointer, backupId: 'not-a-uuid' },
    { ...cachePointer, dir: 'workspace' },
    { ...cachePointer, dir: '/workspace/../tmp' },
    { ...cachePointer, dir: '/workspace\0escape' },
  ])('misses when the pointer is malformed', async (pointer) => {
    const bucket = fakeBucket({ pointer });

    await expect(
      lookupSnapshotCache(bindings(bucket), { key: 'key-1', label: 'build' })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('misses when pointer JSON cannot be decoded', async () => {
    const bucket = fakeBucket({ pointer: new SyntaxError('invalid JSON') });

    await expect(
      lookupSnapshotCache(bindings(bucket), { key: 'key-1', label: 'build' })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it.each(['/workspace', '/workspace/node_modules'])(
    'returns a snapshot for a usable backup at %s',
    async (dir) => {
      const bucket = fakeBucket({ pointer: { ...cachePointer, dir } });

      await expect(
        lookupSnapshotCache(bindings(bucket), {
          key: 'key-1',
          label: 'build',
        })
      ).resolves.toEqual({
        status: 'hit',
        snapshot: { id: backupId, dir },
        cachePointer: {
          key: 'key-1',
          createdAt: '2026-07-30T00:00:00.000Z',
          sizeBytes: 123,
        },
      });
    }
  );

  it('misses when the pointed-to backup is expired', async () => {
    const bucket = fakeBucket({
      pointer: cachePointer,
      metadata: { createdAt: '2026-07-01T00:00:00.000Z', ttl: 60 },
    });

    await expect(
      lookupSnapshotCache(bindings(bucket), { key: 'key-1', label: 'build' })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('misses when backup metadata is malformed', async () => {
    const bucket = fakeBucket({
      pointer: cachePointer,
      metadata: { createdAt: '2026-07-30T00:00:00.000Z', ttl: 'forever' },
    });

    await expect(
      lookupSnapshotCache(bindings(bucket), { key: 'key-1', label: 'build' })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('misses when backup metadata JSON cannot be decoded', async () => {
    const bucket = fakeBucket({
      pointer: cachePointer,
      metadata: new SyntaxError('invalid JSON'),
    });

    await expect(
      lookupSnapshotCache(bindings(bucket), { key: 'key-1', label: 'build' })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('misses when backup expiry overflows', async () => {
    const bucket = fakeBucket({
      pointer: cachePointer,
      metadata: {
        createdAt: '2026-07-30T00:00:00.000Z',
        ttl: Number.MAX_VALUE,
      },
    });

    await expect(
      lookupSnapshotCache(bindings(bucket), { key: 'key-1', label: 'build' })
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('publishes a usable backup and returns its cache metadata', async () => {
    const bucket = fakeBucket();

    await expect(
      publishSnapshotCache(bindings(bucket), {
        key: 'key-1',
        label: 'build',
        snapshot: { id: backupId, dir: '/workspace' },
        producedBySha: 'commit-1',
      })
    ).resolves.toEqual({
      key: 'key-1',
      createdAt: '2026-07-30T00:00:00.000Z',
      sizeBytes: 123,
    });
    expect(bucket.put).toHaveBeenCalledWith(
      'cache/key-1.json',
      JSON.stringify({
        backupId,
        dir: '/workspace',
        producedBySha: 'commit-1',
        createdAt: '2026-07-30T00:00:00.000Z',
      })
    );
  });

  it('publishes a nested workspace output', async () => {
    const bucket = fakeBucket();

    await publishSnapshotCache(bindings(bucket), {
      key: 'key-1',
      label: 'install',
      snapshot: { id: backupId, dir: '/workspace/node_modules' },
      producedBySha: 'commit-1',
    });

    expect(bucket.put).toHaveBeenCalledWith(
      'cache/key-1.json',
      expect.stringContaining('"dir":"/workspace/node_modules"')
    );
  });

  it('refuses to publish a backup outside the runner workspace', async () => {
    const bucket = fakeBucket();

    await expect(
      publishSnapshotCache(bindings(bucket), {
        key: 'key-1',
        label: 'build',
        snapshot: { id: backupId, dir: '/tmp' },
        producedBySha: 'commit-1',
      })
    ).rejects.toThrow('build produced a backup outside /workspace');
    expect(bucket.put).not.toHaveBeenCalled();
  });
});

function fakeBucket(options?: { pointer?: unknown; metadata?: unknown }) {
  const metadata =
    options && 'metadata' in options
      ? options.metadata
      : {
          createdAt: '2026-07-30T00:00:00.000Z',
          ttl: 30 * 24 * 60 * 60,
        };
  return {
    get: vi.fn().mockImplementation((key: string) => {
      if (key.startsWith('cache/')) {
        return Promise.resolve(
          options && 'pointer' in options
            ? { json: () => json(options.pointer) }
            : null
        );
      }
      return Promise.resolve({ json: () => json(metadata) });
    }),
    head: vi.fn().mockResolvedValue({ size: 123 }),
    put: vi.fn().mockResolvedValue(undefined),
  };
}

function json(value: unknown) {
  return value instanceof Error
    ? Promise.reject(value)
    : Promise.resolve(value);
}

function bindings(bucket: ReturnType<typeof fakeBucket>) {
  return fromPartial<Bindings>({ BACKUP_BUCKET: bucket });
}

const backupId = '123e4567-e89b-12d3-a456-426614174000';

const cachePointer = {
  backupId,
  dir: '/workspace',
  producedBySha: 'commit-1',
  createdAt: '2026-07-30T00:00:00.000Z',
};

const input = {
  repo: 'cloudflare-artifacts:cloudflare/example:refs/heads/main',
  label: 'build',
  command: 'bun run build',
  paths: ['bun.lock'],
  blobs: [{ path: 'bun.lock', sha: 'blob-sha' }],
} satisfies CacheKeyInput;
