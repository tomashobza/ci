// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { posix } from 'node:path';
import { z } from 'zod';
import type { Bindings } from '../env';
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
  localBucket: z.boolean().optional(),
});
const outputManifestSchema = z.object({
  version: z.literal(1),
  producedBySha: z.string().min(1),
  createdAt: z.string().min(1),
  outputs: z.array(manifestOutputSchema).min(1),
});
const backupMetadataSchema = z.object({
  createdAt: z.string().min(1),
  ttl: z.number().finite().positive(),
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
};

const CACHE_PREFIX = 'cache';
const BACKUP_PREFIX = 'backups';
const BACKUP_META = 'meta.json';
const BACKUP_ARCHIVE = 'data.sqsh';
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
  if (input.outputPaths.length === 0) {
    throw new Error(`cache(${input.label}): outputs must not be empty`);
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
  const pathsMatch =
    manifest.outputs.length === expectedPaths.length &&
    manifest.outputs.every(
      (output, index) => output.path === expectedPaths[index]
    );
  if (!pathsMatch) {
    logDecision(input, 'MISS', 'paths-mismatch');
    return { status: 'miss' };
  }
  const usable = await Promise.all(
    manifest.outputs.map((output) => isBackupUsable(env, output.backupId))
  );
  if (usable.some((value) => !value)) {
    logDecision(input, 'MISS', 'backup-unusable');
    return { status: 'miss' };
  }
  const outputs = manifest.outputs.map((output) => ({
    id: output.backupId,
    path: output.path,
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
  if (input.outputs.length === 0) {
    throw new Error(`${input.label} produced no cacheable outputs`);
  }
  const candidate = {
    version: 1 as const,
    producedBySha: input.producedBySha,
    createdAt: new Date().toISOString(),
    outputs: input.outputs.map((output) => ({
      backupId: output.id,
      path: output.path,
      ...(output.localBucket === undefined
        ? {}
        : { localBucket: output.localBucket }),
    })),
  };
  const parsed = outputManifestSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(`${input.label} produced invalid output handles`);
  }
  const usable = await Promise.all(
    parsed.data.outputs.map((output) => isBackupUsable(env, output.backupId))
  );
  if (usable.some((value) => !value)) {
    throw new Error(`${input.label} produced an unreadable cached output`);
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

async function isBackupUsable(
  env: Bindings,
  backupId: string
): Promise<boolean> {
  const meta = await env.BACKUP_BUCKET.get(
    `${BACKUP_PREFIX}/${backupId}/${BACKUP_META}`
  );
  if (!meta) {
    console.log('[output-cache] backup metadata missing', { backupId });
    return false;
  }
  let value: unknown;
  try {
    value = await meta.json<unknown>();
  } catch (error) {
    console.log('[output-cache] backup metadata unreadable', {
      backupId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  const parsed = backupMetadataSchema.safeParse(value);
  if (!parsed.success) {
    console.log('[output-cache] backup metadata invalid', {
      backupId,
      issues: parsed.error.issues,
    });
    return false;
  }
  const { createdAt, ttl } = parsed.data;
  const expiresAt = new Date(createdAt).getTime() + ttl * 1000;
  if (!Number.isFinite(expiresAt) || Date.now() + TTL_BUFFER_MS > expiresAt) {
    console.log('[output-cache] backup expired or invalid TTL', {
      backupId,
      createdAt,
      ttl,
      expiresAt: Number.isFinite(expiresAt)
        ? new Date(expiresAt).toISOString()
        : String(expiresAt),
      now: new Date().toISOString(),
    });
    return false;
  }
  const archive = await env.BACKUP_BUCKET.head(
    `${BACKUP_PREFIX}/${backupId}/${BACKUP_ARCHIVE}`
  );
  if (!archive) {
    console.log('[output-cache] backup archive missing', { backupId });
    return false;
  }
  return true;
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

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input)
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
