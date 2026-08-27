// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CapturedOutput, OutputHandle } from '../output';

export type RunStepInput = {
  label: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  // Explicit outputs restored in order before the command.
  inputs?: OutputHandle[];
  // Relative workspace directories captured after successful execution.
  outputPaths: string[];
  // Output TTL in seconds. Omitted falls back to the Sandbox default (3 days).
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

export type RunStepResult = RunOutput & {
  outputs: CapturedOutput[];
};

export interface Runner {
  readonly name: string;
  run(input: RunStepInput): Promise<RunStepResult>;
}
