import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Bindings } from '../env';
import {
  lookupOutputCache,
  publishOutputCache,
  resolveOutputCacheKey,
  type OutputCacheKeyInput,
} from './cache';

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

  it('normalizes cwd and environment variable names', async () => {
    const first = await resolveOutputCacheKey({
      ...output,
      cwd: './packages/app/',
      envNames: ['NODE_ENV', 'TOKEN', 'TOKEN'],
    });
    const second = await resolveOutputCacheKey({
      ...output,
      cwd: 'packages/app',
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
});

describe('output cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-31T00:00:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('misses when no pointer exists', async () => {
    const bucket = fakeBucket();

    await expect(
      lookupOutputCache(bindings(bucket), cacheInput)
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it.each([
    { backupId: 123 },
    { ...cachePointer, backupId: 'not-a-uuid' },
    { ...cachePointer, dir: 'workspace' },
    { ...cachePointer, dir: '/workspace/../tmp' },
  ])('misses when the pointer is malformed', async (pointer) => {
    const bucket = fakeBucket({ pointer });

    await expect(
      lookupOutputCache(bindings(bucket), cacheInput)
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('returns a reusable nested output handle', async () => {
    const bucket = fakeBucket({
      pointer: { ...cachePointer, localBucket: true },
    });

    await expect(
      lookupOutputCache(bindings(bucket), cacheInput)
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
    const bucket = fakeBucket({
      pointer: { ...cachePointer, dir: '/workspace' },
    });

    await expect(
      lookupOutputCache(bindings(bucket), cacheInput)
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('misses when the backup is expired or missing', async () => {
    const expired = fakeBucket({
      pointer: cachePointer,
      metadata: { createdAt: '2026-07-01T00:00:00.000Z', ttl: 60 },
    });
    await expect(
      lookupOutputCache(bindings(expired), cacheInput)
    ).resolves.toEqual({ status: 'miss' });

    const missingArchive = fakeBucket({
      pointer: cachePointer,
      archive: null,
    });
    await expect(
      lookupOutputCache(bindings(missingArchive), cacheInput)
    ).resolves.toEqual({ status: 'miss' });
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

  it('refuses to publish an output outside the workspace', async () => {
    const bucket = fakeBucket();

    await expect(
      publishOutputCache(bindings(bucket), {
        key: 'output-key',
        label: 'install',
        output: { id: backupId, path: '/tmp' },
        producedBySha: 'commit-1',
      })
    ).rejects.toThrow('install produced an output outside /workspace');
    expect(bucket.put).not.toHaveBeenCalled();
  });
});

function fakeBucket(options?: {
  pointer?: unknown;
  metadata?: unknown;
  archive?: { size: number } | null;
}) {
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
    head: vi
      .fn()
      .mockResolvedValue(
        options && 'archive' in options ? options.archive : { size: 123 }
      ),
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
  dir: '/workspace/node_modules',
  producedBySha: 'commit-1',
  createdAt: '2026-07-30T00:00:00.000Z',
};
const cacheInput = {
  key: 'output-key',
  label: 'install',
  path: 'node_modules',
};
