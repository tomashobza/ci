import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Bindings } from '../env';
import {
  lookupStepOutputCache,
  publishStepOutputCache,
  resolveStepCacheKey,
  type StepCacheKeyInput,
} from './cache';

describe('resolveStepCacheKey', () => {
  const input = {
    repository: 'cloudflare-artifacts:cloudflare/example',
    label: 'build',
    command: 'npm run build',
    envNames: ['TOKEN'],
    outputPaths: ['dist', 'generated-types'],
    key: 'source-key',
  } satisfies StepCacheKeyInput;

  it('normalizes cwd, output paths, and environment variable names', async () => {
    const first = await resolveStepCacheKey({
      ...input,
      cwd: './packages/app/',
      envNames: ['NODE_ENV', 'TOKEN', 'TOKEN'],
      outputPaths: ['./dist/', 'generated-types/'],
    });
    const second = await resolveStepCacheKey({
      ...input,
      cwd: 'packages/app',
      envNames: ['TOKEN', 'NODE_ENV'],
    });

    expect(first).toBe(second);
  });

  it.each([
    ['repository', { repository: 'cloudflare-artifacts:cloudflare/other' }],
    ['label', { label: 'build-production' }],
    ['command', { command: 'npm run build:production' }],
    ['cwd', { cwd: 'packages/app' }],
    ['environment names', { envNames: ['TOKEN', 'NODE_ENV'] }],
    ['output path', { outputPaths: ['public', 'generated-types'] }],
    ['output order', { outputPaths: ['generated-types', 'dist'] }],
    ['caller key', { key: 'other-source-key' }],
  ])('changes when %s changes', async (_field, change) => {
    expect(await resolveStepCacheKey({ ...input, ...change })).not.toBe(
      await resolveStepCacheKey(input)
    );
  });

  it('rejects empty keys and output sets', async () => {
    await expect(resolveStepCacheKey({ ...input, key: '   ' })).rejects.toThrow(
      'key must not be empty'
    );
    await expect(
      resolveStepCacheKey({ ...input, outputPaths: [] })
    ).rejects.toThrow('outputs must not be empty');
  });
});

describe('step output cache manifest', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-31T00:00:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('reads one manifest and returns separate ordered handles', async () => {
    const bucket = fakeBucket({ manifest });

    await expect(
      lookupStepOutputCache(bindings(bucket), cacheInput)
    ).resolves.toEqual({
      status: 'hit',
      outputs: [
        {
          id: distBackupId,
          path: '/workspace/dist',
          identity: 'dist-identity',
        },
        {
          id: typesBackupId,
          path: '/workspace/generated-types',
          identity: 'types-identity',
          localBucket: true,
        },
      ],
    });
    expect(bucket.get).toHaveBeenCalledWith('cache/step-key.json');
    expect(
      bucket.get.mock.calls.filter(([key]) => key === 'cache/step-key.json')
    ).toHaveLength(1);
    expect(bucket.head).toHaveBeenCalledTimes(2);
  });

  it('misses for missing, unreadable, and malformed manifests', async () => {
    await expect(
      lookupStepOutputCache(bindings(fakeBucket()), cacheInput)
    ).resolves.toEqual({ status: 'miss' });
    await expect(
      lookupStepOutputCache(
        bindings(fakeBucket({ manifest: new SyntaxError('invalid JSON') })),
        cacheInput
      )
    ).resolves.toEqual({ status: 'miss' });
    await expect(
      lookupStepOutputCache(
        bindings(fakeBucket({ manifest: { ...manifest, version: 1 } })),
        cacheInput
      )
    ).resolves.toEqual({ status: 'miss' });
  });

  it('misses when output paths or order differ', async () => {
    const bucket = fakeBucket({
      manifest: {
        ...manifest,
        outputs: [...manifest.outputs].reverse(),
      },
    });

    await expect(
      lookupStepOutputCache(bindings(bucket), cacheInput)
    ).resolves.toEqual({ status: 'miss' });
    expect(bucket.head).not.toHaveBeenCalled();
  });

  it('misses when any output backup is unavailable', async () => {
    const expired = fakeBucket({
      manifest,
      metadata: {
        [typesBackupId]: {
          createdAt: '2026-07-01T00:00:00.000Z',
          ttl: 60,
        },
      },
    });

    await expect(
      lookupStepOutputCache(bindings(expired), cacheInput)
    ).resolves.toEqual({ status: 'miss' });

    const missingArchive = fakeBucket({
      manifest,
      missingArchives: [distBackupId],
    });
    await expect(
      lookupStepOutputCache(bindings(missingArchive), cacheInput)
    ).resolves.toEqual({ status: 'miss' });
  });

  it('publishes the complete output set with one manifest write', async () => {
    const bucket = fakeBucket();

    await publishStepOutputCache(bindings(bucket), {
      key: 'step-key',
      label: 'build',
      outputs: [
        {
          id: distBackupId,
          path: '/workspace/dist',
          identity: 'dist-identity',
        },
        {
          id: typesBackupId,
          path: '/workspace/generated-types',
          identity: 'types-identity',
          localBucket: true,
        },
      ],
      producedBySha: 'commit-1',
    });

    expect(bucket.put).toHaveBeenCalledOnce();
    expect(bucket.put).toHaveBeenCalledWith(
      'cache/step-key.json',
      JSON.stringify(manifest)
    );
    expect(bucket.head).toHaveBeenCalledTimes(2);
  });

  it('does not publish invalid or unavailable output sets', async () => {
    const invalid = fakeBucket();
    await expect(
      publishStepOutputCache(bindings(invalid), {
        key: 'step-key',
        label: 'build',
        outputs: [
          {
            id: distBackupId,
            path: '/tmp/dist',
            identity: 'dist-identity',
          },
        ],
        producedBySha: 'commit-1',
      })
    ).rejects.toThrow('build produced invalid output handles');
    expect(invalid.put).not.toHaveBeenCalled();

    const unavailable = fakeBucket({ missingArchives: [distBackupId] });
    await expect(
      publishStepOutputCache(bindings(unavailable), {
        key: 'step-key',
        label: 'build',
        outputs: [
          {
            id: distBackupId,
            path: '/workspace/dist',
            identity: 'dist-identity',
          },
        ],
        producedBySha: 'commit-1',
      })
    ).rejects.toThrow('build produced an unreadable cached output');
    expect(unavailable.put).not.toHaveBeenCalled();
  });
});

function fakeBucket(options?: {
  manifest?: unknown;
  metadata?: Record<string, unknown>;
  missingArchives?: string[];
}) {
  const defaultMetadata = {
    createdAt: '2026-07-30T00:00:00.000Z',
    ttl: 30 * 24 * 60 * 60,
  };
  return {
    get: vi.fn().mockImplementation((key: string) => {
      if (key.startsWith('cache/')) {
        return Promise.resolve(
          options && 'manifest' in options
            ? { json: () => json(options.manifest) }
            : null
        );
      }
      const backupId = key.split('/')[1]!;
      const metadata = options?.metadata?.[backupId] ?? defaultMetadata;
      return Promise.resolve({ json: () => json(metadata) });
    }),
    head: vi.fn().mockImplementation((key: string) => {
      const backupId = key.split('/')[1]!;
      return Promise.resolve(
        options?.missingArchives?.includes(backupId) ? null : { size: 123 }
      );
    }),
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

const distBackupId = '123e4567-e89b-12d3-a456-426614174000';
const typesBackupId = '223e4567-e89b-12d3-a456-426614174000';
const manifest = {
  version: 2,
  producedBySha: 'commit-1',
  createdAt: '2026-07-31T00:00:00.000Z',
  outputs: [
    {
      backupId: distBackupId,
      path: '/workspace/dist',
      identity: 'dist-identity',
    },
    {
      backupId: typesBackupId,
      path: '/workspace/generated-types',
      identity: 'types-identity',
      localBucket: true,
    },
  ],
};
const cacheInput = {
  key: 'step-key',
  label: 'build',
  outputPaths: ['dist', 'generated-types'],
};
