// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

// Shared contract between the static CI workflow and its sandbox runner.

import type { OutputDeclaration, OutputHandle } from '../ci/output';

export type { OutputDeclaration, OutputHandle };

export type SourceControlProviderDefinition<
  TId extends string = string,
  TEvent extends { type: string } = { type: string },
  TProviderData = unknown,
> = {
  id: TId;
  event: TEvent;
  providerData: TProviderData;
};

export type CloudflareArtifactsEvent = { type: 'push' } | { type: 'tag' };

export type CloudflareArtifactsPushEvent = {
  id?: string;
  type: 'cf.artifacts.repo.pushed';
  source: {
    namespace: string;
    repoName: string;
  };
  payload: {
    ref: string;
    before: string;
    after: string;
    commits: Array<{
      id: string;
      message: string;
      author: { name: string; email: string };
    }>;
  };
};

export type CloudflareArtifacts = SourceControlProviderDefinition<
  'cloudflare-artifacts',
  CloudflareArtifactsEvent,
  { namespace: string }
>;

export type GitHubEvent = { type: 'push' } | { type: 'tag' };

export type GitHub = SourceControlProviderDefinition<
  'github',
  GitHubEvent,
  { installationId?: number }
>;

export type CiProvider = CloudflareArtifacts | GitHub;

// Where a run's source lives. This is display/deployment-origin metadata rather
// than the source-control provider ID.
export type CiRemote = 'cloudflare' | 'github';

export type CiParams<
  TProvider extends SourceControlProviderDefinition = CiProvider,
> = TProvider extends SourceControlProviderDefinition
  ? {
      provider: TProvider['id'];
      providerData: TProvider['providerData'];
      event: TProvider['event'];
      owner: string;
      repo: string;
      sha: string;
      remote?: CiRemote;

      trigger: 'push' | 'tag';
      // Always the full ref (refs/heads/* or refs/tags/*).
      ref: string;
      branch?: string;
      tag?: string;

      beforeSha?: string;
      headCommitMessage?: string;
      actor?: string;
    }
  : never;

export type CiWorkflowPayload<
  TProvider extends SourceControlProviderDefinition = CiProvider,
> = TProvider extends CloudflareArtifacts
  ? CiParams<TProvider> | CloudflareArtifactsPushEvent
  : CiParams<TProvider>;

export type CiSource<
  TProvider extends SourceControlProviderDefinition = CiProvider,
> = TProvider extends SourceControlProviderDefinition
  ? Pick<CiParams<TProvider>, 'provider' | 'owner' | 'repo' | 'sha'>
  : never;

export type StepConfig = {
  retries?: {
    limit: number;
    delay: number;
    backoff?: 'constant' | 'linear' | 'exponential';
  };
  timeout?: number;
};

export type RunnerConfig = StepConfig & {
  // Maximum command execution time in milliseconds. Defaults to ten seconds
  // less than the durable Workflow step timeout.
  commandTimeoutMs?: number;
  // How long generated outputs remain restorable, in seconds.
  outputRetentionSeconds?: number;
};

export type CacheKeyValue = string | OutputHandle;

export type CacheKeyContext = {
  // Canonically hashes string values and output identities; order-independent.
  hash(...parts: CacheKeyValue[]): Promise<string>;
  fileHash(files: string[]): Promise<string>;
};

export type RunnerCacheKey = (
  context: CacheKeyContext
) => string | Promise<string>;

export type CheckoutOptions = {
  name?: string;
  config?: RunnerConfig;
};

export type RunnerOptions = {
  // Names identify durable Workflow steps and must be deterministic.
  name: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  // Restored sequentially before the command. Later inputs overlay earlier ones.
  inputs?: OutputHandle[];
  // Directories captured after success; may be empty for a completion-only step.
  outputs?: OutputDeclaration[];
  // Enables cross-run reuse. Resolver functions run inside this Workflow step.
  key?: RunnerCacheKey;
  config?: RunnerConfig;
  cloudflareCredentials?: boolean | { accountId: string };
  // Names of Worker secrets/vars resolved and injected into the command.
  secrets?: string[];
};

export type CiRunnerLogs = {
  stdout: string | ReadableStream<Uint8Array>;
  stderr: string | ReadableStream<Uint8Array>;
};

export type CiRunnerResult = {
  exitCode: number;
  logs: CiRunnerLogs;
  // Ordered exactly like the runner's output declarations.
  outputs: OutputHandle[];
  // True only when every output was reused and the command did not execute.
  skipped: boolean;
};

export type CiContext = {
  /** Checks out the event source as one explicit output handle. */
  checkout(options?: CheckoutOptions): Promise<CiRunnerResult>;
  /** Starts a runner in a fresh workspace populated only by its ordered inputs. */
  runner(options: RunnerOptions): Promise<CiRunnerResult>;
};
