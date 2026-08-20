// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { OutputHandle } from '../output';
import type { SourceControlCheckout } from '../../source-control';

export type RunStepInput = {
  label: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  // Temporary legacy checkout path; explicit-output steps leave this undefined.
  source?: SourceControlCheckout;
  extraEnv?: Record<string, string>;
  // Explicit outputs restored after the temporary source checkout, in order.
  inputs?: OutputHandle[];
  // Relative workspace directories to capture after successful execution.
  // Undefined retains the legacy workspace snapshot; an empty list captures none.
  outputPaths?: string[];
  // Backup TTL in seconds. Omitted falls back to the sandbox default (3 days).
  ttlSeconds?: number;
};

export type RunOutput = {
  exitCode: number;
  logs: {
    stdout: string | ReadableStream<Uint8Array>;
    stderr: string | ReadableStream<Uint8Array>;
  };
  preview: { stdout: string; stderr: string };
};

export type RunStepResult<S> = RunOutput & {
  // Legacy workspace lineage, retained until the public API cutover.
  snapshot?: S;
  outputs?: OutputHandle[];
};

export interface Runner<S> {
  readonly name: string;
  run(input: RunStepInput & { restore?: S }): Promise<RunStepResult<S>>;
}
