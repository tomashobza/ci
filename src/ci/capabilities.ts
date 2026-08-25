// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod';
import type { Bindings } from '../env';
import type { SourceControlProviderDefinition } from '../pipeline';
import type {
  SourceControlProvider,
  SourceControlSource,
} from '../source-control';
import type { SourceControlAdapter } from '../source-control-adapter';
import {
  lookupStepOutputCache,
  publishStepOutputCache,
  resolveStepCacheKey,
} from './cache';
import {
  identifyOutputs,
  normalizeOutputPath,
  type OutputDeclaration,
  type OutputHandle,
} from './output';
import { SandboxRunner } from './runners/sandbox';
import {
  withStepNotification,
  type CompletedStepExecution,
  type StepExecution,
  type StepResult,
} from './step-notification';

const DEFAULT_OUTPUT_TTL_SECONDS = 30 * 24 * 60 * 60;
const cloudflareCredentialsSchema = z.union([
  z.literal(true),
  z.object({ accountId: z.string().min(1) }),
]);

export type CiRunStepInput = {
  label: string;
  command: string;
  cwd?: string;
  commandTimeoutMs?: number;
  provider: string;
  providerData: unknown;
  source: { owner: string; repo: string; ref?: string; sha: string };
  instanceId: string;
  attempt?: number;
  inputs?: OutputHandle[];
  outputs: OutputDeclaration[];
  key?: string;
  outputTtlSeconds?: number;
  cloudflareCredentials?: boolean | { accountId: string };
  sourceControlCredentials?: boolean;
  env?: Record<string, string>;
  secrets?: string[];
};

export type CiRunStepResult = StepResult;

type PreparedStep = {
  source: SourceControlSource;
  extraEnv: Record<string, string>;
};

/**
 * Runs one explicit-output step. A valid output manifest skips the command;
 * otherwise all declared outputs are regenerated and published together.
 */
export async function runCiStep<
  TProvider extends SourceControlProviderDefinition,
>(
  env: Bindings,
  sourceControl: SourceControlAdapter<TProvider>,
  input: CiRunStepInput
): Promise<CiRunStepResult> {
  sourceControl.assertSource({
    provider: input.provider,
    owner: input.source.owner,
    repo: input.source.repo,
  });
  const sourceControlProvider = sourceControl.create(env);
  const prepared = await prepareStep(env, sourceControlProvider, input);
  const cacheKey = await resolveConfiguredCacheKey(
    input,
    Object.keys(prepared.extraEnv)
  );
  const handle = await sourceControlProvider.startStepNotification({
    source: prepared.source,
    instanceId: input.instanceId,
    label: input.label,
    command: input.command,
  });

  return withStepNotification(
    {
      handle,
      label: input.label,
      command: input.command,
      sensitiveValues: Object.values(prepared.extraEnv),
    },
    () => executeStep(env, input, prepared, cacheKey),
    (execution) => finalizeStep(env, input, cacheKey, execution)
  );
}

/** Prepares a step without materializing source implicitly. */
async function prepareStep(
  env: Bindings,
  sourceControlProvider: SourceControlProvider,
  input: CiRunStepInput
): Promise<PreparedStep> {
  const source = { ...input.source, providerData: input.providerData };
  const extraEnv = await resolveStepEnv(
    env,
    sourceControlProvider,
    source,
    input
  );
  return { source, extraEnv };
}

/** Builds command environment without exposing values to cache fingerprints. */
async function resolveStepEnv(
  env: Bindings,
  sourceControlProvider: SourceControlProvider,
  source: SourceControlSource,
  input: CiRunStepInput
): Promise<Record<string, string>> {
  const extraEnv: Record<string, string> = { ...input.env };
  if (
    input.cloudflareCredentials !== undefined &&
    input.cloudflareCredentials !== false
  ) {
    const credentials = normalizeCloudflareCredentials(
      input.cloudflareCredentials,
      input.label
    );
    extraEnv.CLOUDFLARE_API_TOKEN = env.CF_TOKEN;
    if (credentials.accountId) {
      extraEnv.CLOUDFLARE_ACCOUNT_ID = credentials.accountId;
    }
  }
  if (input.sourceControlCredentials) {
    Object.assign(
      extraEnv,
      await sourceControlProvider.getStepCredentialEnv(source)
    );
  }
  for (const name of input.secrets ?? []) {
    const value = env[name];
    if (typeof value !== 'string') {
      throw new Error(
        `Secret ${name} is either not configured on ci-cd-worker or not a string.`
      );
    }
    extraEnv[name] = value;
  }
  return extraEnv;
}

/** Executes a step or skips it when its complete output set is reusable. */
async function executeStep(
  env: Bindings,
  input: CiRunStepInput,
  prepared: PreparedStep,
  cacheKey: string | undefined
): Promise<StepExecution> {
  const cached = cacheKey
    ? await lookupStepOutputCache(env, {
        key: cacheKey,
        label: input.label,
        outputPaths: input.outputs.map((output) => output.path),
      })
    : { status: 'miss' as const };
  if (cached.status === 'hit') {
    const outputs = cached.outputs;
    const message = `cache hit: reusing ${outputs.length} output${outputs.length === 1 ? '' : 's'}`;
    return {
      exitCode: 0,
      logs: { stdout: message, stderr: '' },
      preview: { stdout: message, stderr: '' },
      outputs,
      skipped: true,
      cacheHit: true,
    };
  }

  const runner = new SandboxRunner(env);
  const result = await runner.run({
    label: input.label,
    command: input.command,
    cwd: input.cwd,
    timeoutMs: input.commandTimeoutMs,
    ttlSeconds: input.outputTtlSeconds ?? DEFAULT_OUTPUT_TTL_SECONDS,
    extraEnv: prepared.extraEnv,
    inputs: input.inputs,
    outputPaths: input.outputs.map((output) => output.path),
  });
  if (!Array.isArray(result.outputs)) {
    throw new Error(`${input.label} did not produce its declared outputs`);
  }
  return {
    exitCode: result.exitCode,
    logs: result.logs,
    preview: result.preview,
    outputs: await identifyOutputs(result.outputs, cacheKey),
    skipped: false,
    cacheHit: false,
  };
}

/** Publishes every output generated by an executed step. */
async function finalizeStep(
  env: Bindings,
  input: CiRunStepInput,
  cacheKey: string | undefined,
  execution: CompletedStepExecution
): Promise<CompletedStepExecution> {
  if (execution.skipped || !cacheKey) {
    return execution;
  }
  if (execution.outputs.length !== input.outputs.length) {
    throw new Error(
      `${input.label} produced ${execution.outputs.length} outputs; expected ${input.outputs.length}`
    );
  }
  const expectedPaths = input.outputs.map((output) => output.path);
  if (
    execution.outputs.some(
      (output, index) =>
        output.path !== normalizeOutputPath(expectedPaths[index]!)
    )
  ) {
    throw new Error(`${input.label} produced outputs at unexpected paths`);
  }
  await publishStepOutputCache(env, {
    key: cacheKey,
    label: input.label,
    outputs: execution.outputs,
    producedBySha: input.source.sha,
  });
  return execution;
}

/** Resolves one key for the complete declared output set. */
function resolveConfiguredCacheKey(
  input: CiRunStepInput,
  envNames: string[]
): Promise<string | undefined> {
  if (input.outputs.length === 0) {
    if (input.key !== undefined) {
      throw new Error(
        `runner(${input.label}): key requires at least one output`
      );
    }
    return Promise.resolve(undefined);
  }
  if (input.key === undefined || input.key.trim().length === 0) {
    throw new Error(`runner(${input.label}): key is required with outputs`);
  }
  return resolveStepCacheKey({
    repository: `${input.provider}:${input.source.owner}/${input.source.repo}`,
    label: input.label,
    command: input.command,
    cwd: input.cwd,
    envNames,
    outputPaths: input.outputs.map((output) => output.path),
    key: input.key,
  });
}

/** Validates the runner's Cloudflare credential request. */
function normalizeCloudflareCredentials(
  value: CiRunStepInput['cloudflareCredentials'],
  label: string
): { accountId?: string } {
  const parsed = cloudflareCredentialsSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data === true ? {} : parsed.data;
  }
  throw new Error(
    `runner(${label}): cloudflareCredentials must be true or contain an accountId`
  );
}
