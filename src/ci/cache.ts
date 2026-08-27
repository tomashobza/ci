// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { posix } from 'node:path';
import { z } from 'zod';
import type { Bindings } from '../env';
import { sha256Hex } from '../shared/sha256';
import {
  isWorkspaceOutputPath,
  normalizeOutputPath,
  type OutputHandle,
} from './output';

const BACKUP_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const manifestOutputSchema = z.object({
  backupId: z.string().regex(BACKUP_ID),
  path: z.string().refine(isWorkspaceOutputPath),
  identity: z.string().min(1),
  localBucket: z.boolean().optional(),
});
const outputManifestSchema = z.object({
  version: z.literal(3),
  producedBySha: z.string().min(1),
  createdAt: z.string().min(1),
  ttlSeconds: z.number().finite().positive(),
  outputs: z.array(manifestOutputSchema),
});

export type OutputManifest = z.infer<typeof outputManifestSchema>;

export type StepCacheKeyInput = {
  repository: string;
  label: string;
  command: string;
  cwd?: string;
  envNames: string[];
  outputPaths: string[];
  key: string;
};

export type StepOutputCacheLookup =
  | { status: 'hit'; outputs: OutputHandle[] }
  | { status: 'miss' };

export type StepOutputCacheInput = {
  key: string;
  label: string;
  outputPaths: string[];
};

export type PublishStepOutputCacheInput = Omit<
  StepOutputCacheInput,
  'outputPaths'
> & {
  outputs: OutputHandle[];
  producedBySha: string;
  ttlSeconds: number;
};

const CACHE_PREFIX = 'cache';
const TTL_BUFFER_MS = 60_000;

/** Resolves the deterministic address for one complete runner output set. */
export async function resolveStepCacheKey(
  input: StepCacheKeyInput
): Promise<string> {
  if (!input.repository) {
    throw new Error(`cache(${input.label}): repository must not be empty`);
  }
  if (!input.key || input.key.trim().length === 0) {
    throw new Error(`cache(${input.label}): key must not be empty`);
  }
  return sha256Hex(
    JSON.stringify({
      version: 3,
      repository: input.repository,
      label: input.label,
      execution: {
        command: input.command,
        cwd: normalizeCacheCwd(input.label, input.cwd),
        envNames: [...new Set(input.envNames)].sort(),
      },
      outputPaths: input.outputPaths.map(normalizeOutputPath),
      key: input.key,
    })
  );
}

/** Reads and validates the complete cached output set for a runner. */
export async function lookupStepOutputCache(
  env: Bindings,
  input: StepOutputCacheInput
): Promise<StepOutputCacheLookup> {
  const expectedPaths = input.outputPaths.map(normalizeOutputPath);
  const manifest = await readOutputManifest(env, input.key);
  if (!manifest) {
    logDecision(input, 'MISS', 'manifest-unavailable');
    return { status: 'miss' };
  }
  if (!isManifestFresh(manifest)) {
    logDecision(input, 'MISS', 'manifest-expired');
    return { status: 'miss' };
  }
  const pathsMatch =
    manifest.outputs.length === expectedPaths.length &&
    manifest.outputs.every(
      (output, index) => output.path === expectedPaths[index]
    );
  if (!pathsMatch) {
    logDecision(input, 'MISS', 'paths-mismatch');
    return { status: 'miss' };
  }
  const outputs = manifest.outputs.map((output) => ({
    id: output.backupId,
    path: output.path,
    identity: output.identity,
    ...(output.localBucket === undefined
      ? {}
      : { localBucket: output.localBucket }),
  }));
  logDecision(input, 'HIT');
  return { status: 'hit', outputs };
}

/** Publishes all generated output handles with one final manifest write. */
export async function publishStepOutputCache(
  env: Bindings,
  input: PublishStepOutputCacheInput
): Promise<void> {
  const candidate = {
    version: 3 as const,
    producedBySha: input.producedBySha,
    createdAt: new Date().toISOString(),
    ttlSeconds: input.ttlSeconds,
    outputs: input.outputs.map((output) => ({
      backupId: output.id,
      path: output.path,
      identity: output.identity,
      ...(output.localBucket === undefined
        ? {}
        : { localBucket: output.localBucket }),
    })),
  };
  const parsed = outputManifestSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(`${input.label} produced invalid output handles`);
  }
  await env.BACKUP_BUCKET.put(
    `${CACHE_PREFIX}/${input.key}.json`,
    JSON.stringify(parsed.data)
  );
  console.log('[output-cache] manifest written', {
    label: input.label,
    cacheKey: input.key,
    outputs: parsed.data.outputs.map(({ backupId, path }) => ({
      backupId,
      path,
    })),
    producedBySha: input.producedBySha,
  });
}

async function readOutputManifest(
  env: Bindings,
  key: string
): Promise<OutputManifest | null> {
  const object = await env.BACKUP_BUCKET.get(`${CACHE_PREFIX}/${key}.json`);
  if (!object) {
    return null;
  }
  let value: unknown;
  try {
    value = await object.json<unknown>();
  } catch (error) {
    console.log('[output-cache] manifest unreadable', {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const parsed = outputManifestSchema.safeParse(value);
  if (!parsed.success) {
    console.log('[output-cache] manifest invalid', {
      key,
      issues: parsed.error.issues,
    });
    return null;
  }
  return parsed.data;
}

function isManifestFresh(manifest: OutputManifest): boolean {
  const expiresAt =
    new Date(manifest.createdAt).getTime() + manifest.ttlSeconds * 1000;
  return Number.isFinite(expiresAt) && Date.now() + TTL_BUFFER_MS <= expiresAt;
}

function normalizeCacheCwd(label: string, cwd: string | undefined): string {
  if (!cwd) {
    return '.';
  }
  if (cwd.includes('\0') || posix.isAbsolute(cwd)) {
    throw new Error(`cache(${label}): cwd must be workspace-relative`);
  }
  const normalized = posix.normalize(cwd).replace(/\/+$/, '') || '.';
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`cache(${label}): cwd must be inside /workspace`);
  }
  return normalized;
}

function logDecision(
  input: Pick<StepOutputCacheInput, 'key' | 'label'>,
  result: 'HIT' | 'MISS',
  reason?: string
): void {
  console.log('[output-cache] decision', {
    label: input.label,
    cacheKey: input.key,
    result,
    ...(reason === undefined ? {} : { reason }),
  });
}
