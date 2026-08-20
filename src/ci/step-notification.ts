// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type {
  CacheSnapshotPointer,
  CiRunStepOutput,
  CiRunnerLogs,
  DirectoryBackup,
} from '../pipeline';
import type { OutputHandle } from './output';
import type { StepNotificationHandle } from '../source-control';

type NotifiableStepExecution = {
  exitCode: number;
  logs: CiRunnerLogs;
  preview: { stdout: string; stderr: string };
  cacheHit: boolean;
};

export type StepExecution = NotifiableStepExecution & {
  // The restorable workspace backup (always produced on success), kept separate
  // from the cache pointer below: `snapshot` is the thing you restore,
  // `cachePointer` is only bookkeeping for the deterministic cache indirection.
  snapshot?: DirectoryBackup;
  cachePointer?: CacheSnapshotPointer;
};

export type CompletedStepExecution = StepExecution & {
  snapshot: DirectoryBackup;
};

export type OutputStepExecution = NotifiableStepExecution & {
  outputs?: OutputHandle[];
  skipped: boolean;
};

export type CompletedOutputStepExecution = OutputStepExecution & {
  outputs: OutputHandle[];
};

export type OutputStepResult = Pick<
  CompletedOutputStepExecution,
  'exitCode' | 'logs' | 'outputs' | 'skipped'
>;

type NotificationInput = {
  handle: StepNotificationHandle | null;
  label: string;
  command: string;
  sensitiveValues: string[];
};

/** Runs the legacy snapshot lifecycle through the shared notification boundary. */
export function withStepNotification(
  input: NotificationInput,
  execute: () => Promise<StepExecution>,
  finalize: (
    execution: CompletedStepExecution
  ) => Promise<CompletedStepExecution>
): Promise<CiRunStepOutput> {
  return withNotificationLifecycle(
    input,
    execute,
    (execution) => {
      if (!execution.snapshot) {
        throw new Error(`${input.label} did not produce a workspace snapshot`);
      }
      return { ...execution, snapshot: execution.snapshot };
    },
    finalize,
    (completed) => ({
      exitCode: completed.exitCode,
      logs: completed.logs,
      snapshot: completed.snapshot,
      cachePointer: completed.cachePointer,
    })
  );
}

/** Runs an explicit-output lifecycle through the shared notification boundary. */
export function withOutputStepNotification(
  input: NotificationInput,
  execute: () => Promise<OutputStepExecution>,
  finalize: (
    execution: CompletedOutputStepExecution
  ) => Promise<CompletedOutputStepExecution>
): Promise<OutputStepResult> {
  return withNotificationLifecycle(
    input,
    execute,
    (execution) => {
      if (!execution.outputs) {
        throw new Error(`${input.label} did not produce its declared outputs`);
      }
      return { ...execution, outputs: execution.outputs };
    },
    finalize,
    ({ exitCode, logs, outputs, skipped }) => ({
      exitCode,
      logs,
      outputs,
      skipped,
    })
  );
}

/**
 * Runs and finalizes a runner, then reports success or failure.
 * Failure output is redacted and streamed-log cancellation is attempted.
 * Reporting and cleanup errors do not replace the original runner failure.
 */
async function withNotificationLifecycle<
  TExecution extends NotifiableStepExecution,
  TCompleted extends TExecution,
  TResult,
>(
  input: NotificationInput,
  execute: () => Promise<TExecution>,
  complete: (execution: TExecution) => TCompleted,
  finalize: (execution: TCompleted) => Promise<TCompleted>,
  result: (execution: TCompleted) => TResult
): Promise<TResult> {
  const startedAt = Date.now();
  let execution: NotifiableStepExecution | undefined;

  try {
    const current = await execute();
    execution = current;
    if (current.exitCode !== 0) {
      const { stdout, stderr } = redactPreview(
        current.preview,
        input.sensitiveValues
      );
      throw new Error(
        `${input.label} failed with exit code ${current.exitCode}\n=== stdout ===\n${stdout}\n=== stderr ===\n${stderr}`
      );
    }
    const completed = await finalize(complete(current));
    execution = completed;

    await input.handle?.succeed({
      cacheHit: completed.cacheHit,
      command: input.command,
      durationMs: Date.now() - startedAt,
      logs: redactPreview(completed.preview, input.sensitiveValues),
    });

    return result(completed);
  } catch (error) {
    const safeError = sanitizeError(error, input.sensitiveValues);
    try {
      await cancelLogs(execution?.logs);
    } catch (cleanupError) {
      console.error('Failed to cancel CI log streams', { cleanupError });
    }
    try {
      await input.handle?.fail({
        cacheHit: execution?.cacheHit ?? false,
        command: input.command,
        durationMs: Date.now() - startedAt,
        logs: redactPreview(
          execution?.preview ?? { stdout: '', stderr: '' },
          input.sensitiveValues
        ),
        error: safeError.message,
      });
    } catch (notificationError) {
      console.error('Failed to report CI step failure', { notificationError });
    }
    throw safeError;
  }
}

// Redacts both log streams before they leave the engine. Presentation (framing,
// truncation, markdown) is the provider's job.
function redactPreview(
  logs: { stdout: string; stderr: string },
  sensitiveValues: string[] = []
) {
  return {
    stdout: redact(logs.stdout, sensitiveValues),
    stderr: redact(logs.stderr, sensitiveValues),
  };
}

function sanitizeError(error: unknown, sensitiveValues: string[]) {
  const message = redact(
    error instanceof Error ? error.message : String(error),
    sensitiveValues
  );
  const safe = new Error(message);
  safe.name = error instanceof Error ? error.name : 'Error';
  return safe;
}

function redact(value: string, sensitiveValues: string[]) {
  let redacted = value;
  const values = [...new Set(sensitiveValues.filter(Boolean))].sort(
    (left, right) => right.length - left.length
  );
  for (const sensitive of values) {
    redacted = redacted.split(sensitive).join('[REDACTED]');
  }
  return redacted;
}

async function cancelLogs(logs: CiRunnerLogs | undefined) {
  if (!logs) {
    return;
  }
  await Promise.all(
    [logs.stdout, logs.stderr].map((log) =>
      typeof log === 'string' ? Promise.resolve() : log.cancel()
    )
  );
}
