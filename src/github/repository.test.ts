import { describe, expect, it, vi } from 'vitest';
import { githubRepository } from './repository';

describe('githubRepository', () => {
  it('adapts GitHub object reads to the repository handle shape', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ tree: { sha: 'root-tree' } }))
      .mockResolvedValueOnce(
        jsonResponse({
          tree: [
            {
              path: 'package.json',
              mode: '100644',
              type: 'blob',
              sha: 'package-hash',
            },
          ],
        })
      );
    const repository = githubRepository({
      owner: 'cloudflare',
      repo: 'example',
      fetcher,
    });

    await expect(repository.info()).resolves.toEqual({
      remote: 'https://github.com/cloudflare/example.git',
    });
    await expect(repository.readCommit('commit-sha')).resolves.toEqual({
      treeHash: 'root-tree',
    });
    await expect(repository.readTree('root-tree')).resolves.toEqual([
      {
        name: 'package.json',
        mode: '100644',
        type: 'blob',
        hash: 'package-hash',
      },
    ]);
    expect(repository.createToken).toBeUndefined();
  });
});

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json' },
  });
}
