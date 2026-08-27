// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod';
import { posix } from 'node:path';
import { sha256Hex } from '../shared/sha256';

export type GitHubTreeBlob = { path: string; sha: string };

const GITHUB_API = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';

const commitSchema = z.object({
  tree: z.object({ sha: z.string().min(1) }),
});

const treeSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(
    z.object({
      path: z.string(),
      sha: z.string().min(1),
      type: z.enum(['blob', 'tree', 'commit']),
    })
  ),
});

/** Lists matching immutable blob hashes from a public GitHub commit tree. */
export async function listGitHubTreeBlobs(
  fetcher: typeof fetch,
  source: { owner: string; repo: string; sha: string },
  paths: string[]
): Promise<GitHubTreeBlob[] | null> {
  const repository = `${segment(source.owner)}/${segment(source.repo)}`;
  const commit = await request(
    fetcher,
    `${GITHUB_API}/repos/${repository}/git/commits/${segment(source.sha)}`,
    commitSchema
  );
  const tree = await request(
    fetcher,
    `${GITHUB_API}/repos/${repository}/git/trees/${segment(commit.tree.sha)}?recursive=1`,
    treeSchema
  );
  if (tree.truncated) {
    return null;
  }
  return matchTreeBlobs(
    tree.tree
      .filter((entry) => entry.type === 'blob')
      .map(({ path, sha }) => ({ path, sha })),
    paths
  );
}

export async function githubFilesCacheKey(
  fetcher: typeof fetch,
  source: { owner: string; repo: string; sha: string },
  files: string[]
): Promise<string> {
  const normalized = normalizeFiles(files);
  const blobs = await listGitHubTreeBlobs(fetcher, source, normalized);
  if (!blobs) {
    throw new Error('GitHub source tree is too large to fingerprint');
  }
  const hashes = new Map(blobs.map((blob) => [blob.path, blob.sha]));
  const missing = normalized.filter((file) => !hashes.has(file));
  if (missing.length > 0) {
    throw new Error(`GitHub files not found: ${missing.join(', ')}`);
  }
  return sha256Hex(
    JSON.stringify({
      version: 1,
      files: normalized.map((path) => ({
        path,
        hash: hashes.get(path) as string,
      })),
    })
  );
}

function normalizeFiles(files: string[]): string[] {
  if (files.length === 0) {
    throw new Error('GitHub cache key files must not be empty');
  }
  return [...new Set(files.map(normalizeFile))].sort();
}

function normalizeFile(path: string): string {
  if (!path || path.includes('\0') || posix.isAbsolute(path)) {
    throw new Error(
      `GitHub cache key file must be repository-relative: ${path}`
    );
  }
  const normalized = posix.normalize(path).replace(/\/+$/, '');
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(
      `GitHub cache key file must be repository-relative: ${path}`
    );
  }
  return normalized;
}

function matchTreeBlobs(
  tree: GitHubTreeBlob[],
  patterns: string[]
): GitHubTreeBlob[] {
  const regexps = patterns.map(globToRegExp);
  return tree.filter((entry) => regexps.some((re) => re.test(entry.path)));
}

function globToRegExp(glob: string): RegExp {
  let pattern = '^';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      if (glob[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
      } else {
        pattern += '.*';
        index++;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else {
      pattern += char.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    }
  }
  return new RegExp(`${pattern}$`);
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
