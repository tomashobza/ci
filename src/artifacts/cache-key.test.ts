import { describe, expect, it, vi } from 'vitest';
import { artifactsFilesCacheKey } from './cache-key';

describe('artifactsFilesCacheKey', () => {
  it('is stable across file order, duplicates, and equivalent paths', async () => {
    const artifacts = fakeArtifacts();

    const first = await artifactsFilesCacheKey({
      artifacts,
      repository: 'example',
      revision: 'commit-1',
      files: ['package-lock.json', './package.json', 'package.json'],
    });
    const second = await artifactsFilesCacheKey({
      artifacts,
      repository: 'example',
      revision: 'commit-1',
      files: ['package.json', 'package-lock.json'],
    });

    expect(first).toBe(second);
    expect(artifacts.get).toHaveBeenCalledWith('example');
  });

  it('changes when a selected blob hash changes', async () => {
    const first = await artifactsFilesCacheKey({
      artifacts: fakeArtifacts({ packageHash: 'package-v1' }),
      repository: 'example',
      revision: 'commit-1',
      files: ['package.json'],
    });
    const second = await artifactsFilesCacheKey({
      artifacts: fakeArtifacts({ packageHash: 'package-v2' }),
      repository: 'example',
      revision: 'commit-1',
      files: ['package.json'],
    });

    expect(first).not.toBe(second);
  });

  it('includes paths as well as blob hashes', async () => {
    const artifacts = fakeArtifacts({
      packageHash: 'same-hash',
      lockHash: 'same-hash',
    });

    const packageKey = await artifactsFilesCacheKey({
      artifacts,
      repository: 'example',
      revision: 'commit-1',
      files: ['package.json'],
    });
    const lockKey = await artifactsFilesCacheKey({
      artifacts,
      repository: 'example',
      revision: 'commit-1',
      files: ['package-lock.json'],
    });

    expect(packageKey).not.toBe(lockKey);
  });

  it('fails for missing files, commits, and trees', async () => {
    await expect(
      artifactsFilesCacheKey({
        artifacts: fakeArtifacts(),
        repository: 'example',
        revision: 'commit-1',
        files: ['missing.txt'],
      })
    ).rejects.toThrow('Artifacts files not found: missing.txt');

    await expect(
      artifactsFilesCacheKey({
        artifacts: fakeArtifacts({ missingCommit: true }),
        repository: 'example',
        revision: 'missing-commit',
        files: ['package.json'],
      })
    ).rejects.toThrow('Artifacts commit not found: missing-commit');

    await expect(
      artifactsFilesCacheKey({
        artifacts: fakeArtifacts({ missingTree: true }),
        repository: 'example',
        revision: 'commit-1',
        files: ['package.json'],
      })
    ).rejects.toThrow('Artifacts tree not found: root-tree at /');
  });

  it.each([
    { files: [] },
    { files: [''] },
    { files: ['/package.json'] },
    { files: ['../package.json'] },
  ])('rejects invalid file list $files', async ({ files }) => {
    await expect(
      artifactsFilesCacheKey({
        artifacts: fakeArtifacts(),
        repository: 'example',
        revision: 'commit-1',
        files,
      })
    ).rejects.toThrow(/Artifacts cache key/);
  });
});

function fakeArtifacts(
  options: {
    packageHash?: string;
    lockHash?: string;
    missingCommit?: boolean;
    missingTree?: boolean;
  } = {}
) {
  const repo = {
    readCommit: vi
      .fn()
      .mockResolvedValue(
        options.missingCommit ? null : { treeHash: 'root-tree' }
      ),
    readTree: vi.fn().mockImplementation((hash: string) => {
      if (options.missingTree) {
        return Promise.resolve(null);
      }
      if (hash === 'root-tree') {
        return Promise.resolve([
          {
            name: 'package.json',
            mode: '100644',
            hash: options.packageHash ?? 'package-hash',
            type: 'blob',
          },
          {
            name: 'package-lock.json',
            mode: '100644',
            hash: options.lockHash ?? 'lock-hash',
            type: 'blob',
          },
          {
            name: 'src',
            mode: '040000',
            hash: 'src-tree',
            type: 'tree',
          },
        ]);
      }
      return Promise.resolve([
        {
          name: 'index.ts',
          mode: '100644',
          hash: 'source-hash',
          type: 'blob',
        },
      ]);
    }),
  };
  return {
    get: vi.fn().mockResolvedValue(repo),
  } as unknown as Artifacts;
}
