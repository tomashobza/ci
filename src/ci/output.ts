// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { posix } from 'node:path';
import { sha256Hex } from '../shared/sha256';

const WORKSPACE_DIR = '/workspace';

/** A directory a runner promises to make available after successful execution. */
export type OutputDeclaration = {
  path: string;
};

/** Serializable reference to an output that another runner can restore. */
export type OutputHandle = {
  id: string;
  // Canonical absolute destination under /workspace.
  path: string;
  // Stable declared lineage used for explicit downstream key composition.
  identity: string;
  localBucket?: boolean;
};

/** Internal Sandbox result before the engine assigns semantic identity. */
export type CapturedOutput = Omit<OutputHandle, 'identity'>;

/** Assigns stable keyed identities or backup-scoped unkeyed identities. */
export async function identifyOutputs(
  outputs: CapturedOutput[],
  producerKey: string | undefined
): Promise<OutputHandle[]> {
  return Promise.all(
    outputs.map(async (output, index) => ({
      ...output,
      identity: await sha256Hex(
        JSON.stringify({
          version: 1,
          producer:
            producerKey === undefined
              ? { type: 'backup', id: output.id }
              : { type: 'key', key: producerKey },
          index,
          path: output.path,
        })
      ),
    }))
  );
}

/** Resolves a caller-facing relative output path to its canonical workspace path. */
export function normalizeOutputPath(path: string): string {
  if (!path || path.includes('\0') || posix.isAbsolute(path)) {
    throw new Error(
      `output path must be relative to ${WORKSPACE_DIR}: ${path}`
    );
  }
  const normalized = stripTrailingSlash(posix.normalize(path));
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`output path must be inside ${WORKSPACE_DIR}: ${path}`);
  }
  return normalized === '.'
    ? WORKSPACE_DIR
    : posix.join(WORKSPACE_DIR, normalized);
}

/** Returns whether a persisted backup destination is canonical and workspace-scoped. */
export function isWorkspaceOutputPath(path: string): boolean {
  if (
    !path ||
    path.includes('\0') ||
    (path !== WORKSPACE_DIR && path.endsWith('/')) ||
    posix.normalize(path) !== path
  ) {
    return false;
  }
  return path === WORKSPACE_DIR || path.startsWith(`${WORKSPACE_DIR}/`);
}

function stripTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '') || '.';
}
