import { describe, expect, it, vi } from 'vitest';
import { repositoryFilesHash, type RepositoryHandle } from './repository';

describe('repositoryFilesHash', () => {
  it('is stable across file order, duplicates, and equivalent paths', async () => {
    const repository = fakeRepository();

    const first = await repositoryFilesHash(repository, 'commit-1', [
      'package-lock.json',
      './package.json',
      'package.json',
    ]);
    const second = await repositoryFilesHash(repository, 'commit-1', [
      'package.json',
      'package-lock.json',
    ]);

    expect(first).toBe(second);
  });

  it('changes when a selected blob hash changes', async () => {
    const first = await repositoryFilesHash(
      fakeRepository({ packageHash: 'package-v1' }),
      'commit-1',
      ['package.json']
    );
    const second = await repositoryFilesHash(
      fakeRepository({ packageHash: 'package-v2' }),
      'commit-1',
      ['package.json']
    );

    expect(first).not.toBe(second);
  });

  it('fails for missing files, commits, and trees', async () => {
    await expect(
      repositoryFilesHash(fakeRepository(), 'commit-1', ['missing.txt'])
    ).rejects.toThrow('Repository files not found: missing.txt');
    await expect(
      repositoryFilesHash(
        fakeRepository({ missingCommit: true }),
        'missing-commit',
        ['package.json']
      )
    ).rejects.toThrow('Repository commit not found: missing-commit');
    await expect(
      repositoryFilesHash(fakeRepository({ missingTree: true }), 'commit-1', [
        'package.json',
      ])
    ).rejects.toThrow('Repository tree not found: root-tree at /');
  });
});

function fakeRepository(
  options: {
    packageHash?: string;
    missingCommit?: boolean;
    missingTree?: boolean;
  } = {}
): RepositoryHandle {
  return {
    info: vi.fn().mockResolvedValue({ remote: 'https://example.com/repo.git' }),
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
            hash: 'lock-hash',
            type: 'blob',
          },
        ]);
      }
      return Promise.resolve([]);
    }),
  };
}
