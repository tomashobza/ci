// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { posix } from 'node:path';
import { sha256Hex } from './shared/sha256';

export type RepositoryTreeEntry = {
  name: string;
  mode: string;
  hash: string;
  type: 'blob' | 'tree' | 'commit';
};

export type RepositoryCommit = { treeHash: string };

/** Minimal ArtifactsRepo-compatible contract consumed by the CI engine. */
export type RepositoryHandle = {
  info(): Promise<{ remote: string }>;
  readCommit(hash: string): Promise<RepositoryCommit | null>;
  readTree(hash: string): Promise<RepositoryTreeEntry[] | null>;
  createToken?(
    scope?: 'write' | 'read',
    ttl?: number
  ): Promise<{ id: string; plaintext: string }>;
  revokeToken?(tokenOrId: string): Promise<boolean>;
};

/** Hashes exact files from one immutable repository revision. */
export async function repositoryFilesHash(
  repository: RepositoryHandle,
  revision: string,
  files: string[]
): Promise<string> {
  const normalized = normalizeFiles(files);
  const commit = await repository.readCommit(revision);
  if (!commit) {
    throw new Error(`Repository commit not found: ${revision}`);
  }
  const tree = await walkTree(repository, commit.treeHash, '');
  const hashes = new Map(tree.map((entry) => [entry.path, entry.hash]));
  const missing = normalized.filter((file) => !hashes.has(file));
  if (missing.length > 0) {
    throw new Error(`Repository files not found: ${missing.join(', ')}`);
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

async function walkTree(
  repository: RepositoryHandle,
  treeHash: string,
  prefix: string
): Promise<Array<{ path: string; hash: string }>> {
  const entries = await repository.readTree(treeHash);
  if (!entries) {
    throw new Error(
      `Repository tree not found: ${treeHash} at ${prefix || '/'}`
    );
  }
  const children = await Promise.all(
    entries.map((entry): Promise<Array<{ path: string; hash: string }>> => {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.type === 'tree') {
        return walkTree(repository, entry.hash, path);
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
    throw new Error('Repository hash files must not be empty');
  }
  return [...new Set(files.map(normalizeFile))].sort();
}

function normalizeFile(path: string): string {
  if (!path || path.includes('\0') || posix.isAbsolute(path)) {
    throw new Error(
      `Repository hash file must be repository-relative: ${path}`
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
      `Repository hash file must be repository-relative: ${path}`
    );
  }
  return normalized;
}
