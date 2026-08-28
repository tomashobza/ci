// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { RepositoryCommit, RepositoryTreeEntry } from '../repository';

declare global {
  interface ArtifactsRepo {
    info(): Promise<ArtifactsRepoInfo>;
    readCommit(hash: string): Promise<RepositoryCommit | null>;
    readTree(hash: string): Promise<RepositoryTreeEntry[] | null>;
  }
}

export {};
