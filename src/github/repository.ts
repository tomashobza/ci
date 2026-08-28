// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { RepositoryHandle } from '../repository';
import { readGitHubCommit, readGitHubTree } from './api';

export type GitHubRepositoryInput = {
  owner: string;
  repo: string;
  fetcher?: typeof fetch;
};

/** Adapts a public GitHub repository to the Artifacts-shaped handle contract. */
export function githubRepository(
  input: GitHubRepositoryInput
): RepositoryHandle {
  const fetcher = input.fetcher ?? fetch;
  const source = { owner: input.owner, repo: input.repo };
  return {
    info: () =>
      Promise.resolve({
        remote: `https://github.com/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}.git`,
      }),
    readCommit: (hash) => readGitHubCommit(fetcher, source, hash),
    readTree: (hash) => readGitHubTree(fetcher, source, hash),
  };
}
