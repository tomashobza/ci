import { describe, expect, it, vi } from 'vitest';
import { readGitHubCommit, readGitHubTree } from './api';

const source = { owner: 'cloudflare', repo: 'workers-sdk' };

describe('GitHub object reader', () => {
  it('reads a commit root tree', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ tree: { sha: 'root-tree' } }));

    await expect(
      readGitHubCommit(fetcher, source, 'commit-sha')
    ).resolves.toEqual({ treeHash: 'root-tree' });
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.github.com/repos/cloudflare/workers-sdk/git/commits/commit-sha',
      githubRequest()
    );
  });

  it('reads one tree level in the repository handle shape', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        tree: [
          {
            path: 'package.json',
            mode: '100644',
            type: 'blob',
            sha: 'blob-package',
          },
          {
            path: 'packages',
            mode: '040000',
            type: 'tree',
            sha: 'tree-packages',
          },
        ],
      })
    );

    await expect(readGitHubTree(fetcher, source, 'root-tree')).resolves.toEqual(
      [
        {
          name: 'package.json',
          mode: '100644',
          type: 'blob',
          hash: 'blob-package',
        },
        {
          name: 'packages',
          mode: '040000',
          type: 'tree',
          hash: 'tree-packages',
        },
      ]
    );
  });

  it('throws for failed or malformed API responses', async () => {
    await expect(
      readGitHubCommit(
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(new Response(null, { status: 403 })),
        source,
        'commit-sha'
      )
    ).rejects.toThrow('GitHub API request failed (403)');
    await expect(
      readGitHubCommit(
        vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ tree: {} })),
        source,
        'commit-sha'
      )
    ).rejects.toThrow(/sha/);
  });
});

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json' },
  });
}

function githubRequest() {
  return {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'cloudflare-ci',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  };
}
