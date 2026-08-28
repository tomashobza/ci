// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod';

const GITHUB_API = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';

const commitSchema = z.object({
  tree: z.object({ sha: z.string().min(1) }),
});

const treeSchema = z.object({
  tree: z.array(
    z.object({
      path: z.string(),
      mode: z.string(),
      sha: z.string().min(1),
      type: z.enum(['blob', 'tree', 'commit']),
    })
  ),
});

export async function readGitHubCommit(
  fetcher: typeof fetch,
  source: { owner: string; repo: string },
  hash: string
): Promise<{ treeHash: string }> {
  const repository = `${segment(source.owner)}/${segment(source.repo)}`;
  const commit = await request(
    fetcher,
    `${GITHUB_API}/repos/${repository}/git/commits/${segment(hash)}`,
    commitSchema
  );
  return { treeHash: commit.tree.sha };
}

export async function readGitHubTree(
  fetcher: typeof fetch,
  source: { owner: string; repo: string },
  hash: string
) {
  const repository = `${segment(source.owner)}/${segment(source.repo)}`;
  const tree = await request(
    fetcher,
    `${GITHUB_API}/repos/${repository}/git/trees/${segment(hash)}`,
    treeSchema
  );
  return tree.tree.map((entry) => ({
    name: entry.path,
    mode: entry.mode,
    hash: entry.sha,
    type: entry.type,
  }));
}

async function request<TSchema extends z.ZodType>(
  fetcher: typeof fetch,
  url: string,
  schema: TSchema
): Promise<z.output<TSchema>> {
  const response = await fetcher(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'cloudflare-ci',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API request failed (${response.status}): ${url}`);
  }
  return schema.parse(await response.json());
}

function segment(value: string) {
  return encodeURIComponent(value);
}
