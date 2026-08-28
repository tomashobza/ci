// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import '../artifacts/runtime-types';
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers';
import type {
  CacheKeyContext,
  CheckoutOptions,
  CiContext,
  CiParams,
  CiRunnerResult,
  CiWorkflowPayload,
  CloudflareArtifacts,
  RunnerOptions,
  SourceControlProviderDefinition,
  StepConfig,
} from './types';
import {
  mapArtifactsPushEventToCiParams,
  parseArtifactsPushEvent,
} from '../artifacts/events';
import type { Bindings } from '../env';
import { runCiStep, type CiRunStepInput } from '../ci/capabilities';
import { hashCacheKeyParts } from '../ci/cache-key';
import { CHECKOUT_COMMAND, prepareCheckoutRunner } from '../ci/checkout';
import { repositoryFilesHash, type RepositoryHandle } from '../repository';
import { RunnerGroup } from './runner-group';

const DEFAULT_STEP_TIMEOUT_MS = 12 * 60 * 1000;
const DEFAULT_STEP_CONFIG = {
  retries: { limit: 2, delay: 30_000, backoff: 'linear' },
  timeout: DEFAULT_STEP_TIMEOUT_MS,
} satisfies StepConfig;
const COMMAND_TIMEOUT_MARGIN_MS = 10_000;

type ResolvedRunnerConfig = {
  workflow: {
    retries: NonNullable<StepConfig['retries']>;
    timeout: number;
  };
  commandTimeoutMs: number;
  outputTtlSeconds?: number;
};

type RunContext = Pick<CiRunStepInput, 'provider' | 'source' | 'instanceId'>;

/**
 * Base class for durable CI pipelines.
 * Each runner is a retried Workflow step with explicit ordered inputs and
 * declared outputs. Subclasses implement `pipeline` and may override the
 * Artifacts-shaped repository provider.
 */
export abstract class CIWorkflow<
  TProvider extends SourceControlProviderDefinition = CloudflareArtifacts,
  TBindings extends Bindings = Bindings,
> extends WorkflowEntrypoint<TBindings, CiWorkflowPayload<TProvider>> {
  /** Returns the event repository through the canonical ArtifactsRepo shape. */
  protected async getProvider(
    repoName: string,
    _owner: string
  ): Promise<RepositoryHandle> {
    const artifacts = this.env.ARTIFACTS;
    if (!artifacts) {
      throw new Error('Missing ARTIFACTS binding');
    }
    return artifacts.get(repoName);
  }

  /** Returns the Git remote for the native Artifacts repository. */
  protected getRepositoryRemote(repoName: string, owner: string): string {
    const accountId = this.env.CLOUDFLARE_ACCOUNT_ID;
    if (!/^[a-f\d]{32}$/i.test(accountId)) {
      throw new Error('Invalid Cloudflare account ID');
    }
    return `https://${accountId}.artifacts.cloudflare.net/git/${owner}/${repoName}.git`;
  }

  /**
   * Validates the event source and runs the configured pipeline.
   * This method is owned by the engine; subclasses should implement `pipeline`.
   */
  async run(
    event: WorkflowEvent<CiWorkflowPayload<TProvider>>,
    step: WorkflowStep
  ): Promise<{ conclusion: 'success' }> {
    const payload = this.normalizePayload(event.payload);
    if (!payload) {
      return { conclusion: 'success' };
    }
    const pipelineEvent = { ...event, payload } as WorkflowEvent<
      CiParams<TProvider>
    >;
    await this.pipeline(
      pipelineEvent,
      step,
      this.ciContext(pipelineEvent, step)
    );
    return { conclusion: 'success' };
  }

  private normalizePayload(
    payload: Readonly<CiWorkflowPayload<TProvider>>
  ): CiParams<TProvider> | null {
    if ('provider' in payload) {
      return payload as unknown as CiParams<TProvider>;
    }
    const event = parseArtifactsPushEvent(JSON.stringify(payload));
    const params = event ? mapArtifactsPushEventToCiParams(event) : null;
    return params as CiParams<TProvider> | null;
  }

  /**
   * Defines the repository pipeline.
   * Use `ci` for Sandbox runners and `step` for other durable Workflow work.
   */
  protected abstract pipeline(
    event: WorkflowEvent<CiParams<TProvider>>,
    step: WorkflowStep,
    ci: CiContext
  ): Promise<void>;

  private ciContext(
    event: WorkflowEvent<CiParams<TProvider>>,
    step: WorkflowStep
  ): CiContext {
    const p = event.payload;
    const runContext: RunContext = {
      provider: p.provider,
      source: { owner: p.owner, repo: p.repo, ref: p.ref, sha: p.sha },
      instanceId: event.instanceId,
    };
    const runners = new RunnerGroup();
    const invoke = (options: RunnerOptions): Promise<CiRunnerResult> =>
      runners.run(options, options.inputs ?? [], () => {
        const config = resolveRunnerConfig(options);
        return step
          .do(options.name, config.workflow, async (ctx) => {
            const keyContext: CacheKeyContext = Object.freeze({
              hash: (...parts) => hashCacheKeyParts(options.name, parts),
              fileHash: async (files) =>
                repositoryFilesHash(
                  await this.getProvider(p.repo, p.owner),
                  p.sha,
                  files
                ),
            });
            const key = options.key ? await options.key(keyContext) : undefined;
            return runCiStep(this.env, {
              ...runContext,
              label: options.name,
              attempt: ctx.attempt,
              command: options.command,
              cwd: options.cwd,
              commandTimeoutMs: config.commandTimeoutMs,
              inputs: options.inputs,
              outputs: options.outputs ?? [],
              key,
              outputTtlSeconds: config.outputTtlSeconds,
              cloudflareCredentials: options.cloudflareCredentials,
              env: options.env,
              secrets: options.secrets,
            });
          })
          .then((output) =>
            Object.freeze({ ...output, outputs: [...output.outputs] })
          );
      });

    const checkout = (
      options: CheckoutOptions = {}
    ): Promise<CiRunnerResult> => {
      const runnerOptions: RunnerOptions = {
        name: options.name ?? 'checkout',
        command: CHECKOUT_COMMAND,
        outputs: [{ path: './' }],
        key: () => p.sha,
        config: options.config,
      };
      return runners.run(runnerOptions, [], () => {
        const config = resolveRunnerConfig(runnerOptions);
        return step
          .do(runnerOptions.name, config.workflow, async (ctx) => {
            const repository = await this.getProvider(p.repo, p.owner);
            const prepared = await prepareCheckoutRunner(
              repository,
              this.getRepositoryRemote(p.repo, p.owner),
              p.sha
            );
            try {
              return await runCiStep(this.env, {
                ...runContext,
                label: runnerOptions.name,
                attempt: ctx.attempt,
                command: runnerOptions.command,
                commandTimeoutMs: config.commandTimeoutMs,
                outputs: runnerOptions.outputs ?? [],
                key: p.sha,
                outputTtlSeconds: config.outputTtlSeconds,
                env: prepared.env,
              });
            } finally {
              await prepared.revokeCredentials();
            }
          })
          .then((output) =>
            Object.freeze({ ...output, outputs: [...output.outputs] })
          );
      });
    };

    return Object.freeze({ checkout, runner: invoke });
  }
}

/**
 * Resolves a runner's Workflow step config from RunnerOptions: applies
 * defaults, derives commandTimeoutMs to sit under the step timeout (enforcing
 * the margin), and validates all values are positive.
 */
function resolveRunnerConfig(options: RunnerOptions): ResolvedRunnerConfig {
  const workflow = {
    // Constructing this explicitly keeps runner-only settings out of step.do.
    retries: options.config?.retries ?? DEFAULT_STEP_CONFIG.retries,
    timeout: options.config?.timeout ?? DEFAULT_STEP_CONFIG.timeout,
  };
  assertPositiveFinite(workflow.timeout, options.name, 'timeout');
  const maximum = Math.max(1, workflow.timeout - COMMAND_TIMEOUT_MARGIN_MS);
  const commandTimeoutMs = options.config?.commandTimeoutMs ?? maximum;
  assertPositiveFinite(commandTimeoutMs, options.name, 'commandTimeoutMs');
  if (commandTimeoutMs > maximum) {
    throw new Error(
      `runner(${options.name}): config.commandTimeoutMs must not exceed ${maximum}ms`
    );
  }
  const outputTtlSeconds = options.config?.outputRetentionSeconds;
  if (outputTtlSeconds !== undefined) {
    assertPositiveFinite(
      outputTtlSeconds,
      options.name,
      'outputRetentionSeconds'
    );
  }
  return { workflow, commandTimeoutMs, outputTtlSeconds };
}

function assertPositiveFinite(
  value: number,
  runner: string,
  field: string
): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`runner(${runner}): config.${field} must be positive`);
  }
}
