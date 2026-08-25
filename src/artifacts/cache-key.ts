// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { posix } from 'node:path';

export type ArtifactsFilesCacheKeyInput = {
  artifacts: Artifacts;
  repository: string;
  revision: string;
  files: string[];
};

// The binding API documents these methods, but the current generated
// ArtifactsRepo declaration still omits them. Remove this shim when generated
// types expose the documented object-reader surface.
type ArtifactsTreeEntry = {
  name: string;
  mode: string;
  hash: string;
  type: 'blob' | 'tree' | 'commit';
};
type ArtifactsCommit = { treeHash: string };
type ArtifactsRepoReader = {
  readCommit(hash: string): Promise<ArtifactsCommit | null>;
  readTree(hash: string): Promise<ArtifactsTreeEntry[] | null>;
};

/** Creates a stable string key from exact file blob hashes at one revision. */
export async function artifactsFilesCacheKey(
  input: ArtifactsFilesCacheKeyInput
): Promise<string> {
  if (!input.repository) {
    throw new Error('Artifacts cache key repository must not be empty');
  }
  if (!input.revision) {
    throw new Error('Artifacts cache key revision must not be empty');
  }
  const files = normalizeFiles(input.files);
  const repo = (await input.artifacts.get(
    input.repository
  )) as unknown as ArtifactsRepoReader;
  const commit = await repo.readCommit(input.revision);
  if (!commit) {
    throw new Error(`Artifacts commit not found: ${input.revision}`);
  }
  const tree = await walkTree(repo, commit.treeHash, '');
  const hashes = new Map(tree.map((entry) => [entry.path, entry.hash]));
  const missing = files.filter((file) => !hashes.has(file));
  if (missing.length > 0) {
    throw new Error(`Artifacts files not found: ${missing.join(', ')}`);
  }
  return sha256Hex(
    JSON.stringify({
      version: 1,
      files: files.map((path) => ({ path, hash: hashes.get(path) as string })),
    })
  );
}

async function walkTree(
  repo: ArtifactsRepoReader,
  treeHash: string,
  prefix: string
): Promise<Array<{ path: string; hash: string }>> {
  const entries = await repo.readTree(treeHash);
  if (!entries) {
    throw new Error(
      `Artifacts tree not found: ${treeHash} at ${prefix || '/'}`
    );
  }
  const children = await Promise.all(
    entries.map((entry): Promise<Array<{ path: string; hash: string }>> => {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.type === 'tree') {
        return walkTree(repo, entry.hash, path);
      }
      return Promise.resolve(
        entry.type === 'blob' ? [{ path, hash: entry.hash }] : []
      );
    })
  );
  return children.flat();
}

function normalizeFiles(files: string[]): string[] {
  if (files.length === 0) {
    throw new Error('Artifacts cache key files must not be empty');
  }
  return [...new Set(files.map(normalizeFile))].sort();
}

function normalizeFile(path: string): string {
  if (!path || path.includes('\0') || posix.isAbsolute(path)) {
    throw new Error(
      `Artifacts cache key file must be repository-relative: ${path}`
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
      `Artifacts cache key file must be repository-relative: ${path}`
    );
  }
  return normalized;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input)
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
