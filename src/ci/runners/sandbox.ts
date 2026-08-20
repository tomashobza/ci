// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { getSandbox, type DirectoryBackup } from '@cloudflare/sandbox';
import { posix } from 'node:path';
import type { Bindings } from '../../env';
import {
  checkoutSourceEnv,
  checkoutSourceScript,
} from '../../shared/source-checkout';
import { slugify } from '../../shared/slugify';
import {
  isWorkspaceOutputPath,
  normalizeOutputPath,
  type OutputHandle,
} from '../output';
import type { RunStepInput, RunStepResult, Runner } from './runner';

// Sandbox implementation limits. Pipeline-facing command and Snapshot
// retention settings are supplied through RunnerConfig.
const WORKSPACE_DIR = '/workspace';
const STDOUT_FILE = '/tmp/ci-step.out';
const STDERR_FILE = '/tmp/ci-step.err';
const COMMAND_TIMEOUT_MS = 11 * 60 * 1000;
const SOURCE_TIMEOUT_MS = 5 * 60 * 1000;
const PORT_READY_TIMEOUT_MS = 60_000;
// Keep notification and failure previews bounded by slicing each stream to its
// tail in the sandbox, where command failures usually surface.
const TAIL_BYTES = 28_000;
// Two inline logs plus result metadata must remain below Workflows' 1 MiB limit.
const INLINE_LOG_BYTES = 300_000;

export class SandboxRunner implements Runner<DirectoryBackup> {
  readonly name = 'sandbox';

  constructor(private readonly env: Bindings) {}

  /**
   * Copies source, restores explicit inputs in order, runs the command, and
   * captures declared output directories after a successful exit. Until the
   * orchestration cutover, callers without outputPaths retain the legacy
   * `/workspace` snapshot behavior. Large log streams keep the Sandbox alive
   * until they are read or cancelled.
   */
  async run(
    input: RunStepInput & { restore?: DirectoryBackup }
  ): Promise<RunStepResult<DirectoryBackup>> {
    const outputPaths = input.outputPaths?.map(normalizeOutputPath);
    const inputs = input.inputs?.map(toDirectoryBackup) ?? [];

    // create the sandbox handle
    const sandbox = getSandbox(this.env.SANDBOX, createRunnerId(input.label), {
      transport: 'http',
      enableDefaultSession: false,
      containerTimeouts: { portReadyTimeoutMS: PORT_READY_TIMEOUT_MS },
    });

    let cleanupTransferredToStreams = false;
    try {
      if (input.restore) {
        await sandbox.restoreBackup(input.restore);
        // Overlay (no rm) so cached node_modules survive while tracked source
        // files are refreshed to this commit. The restored archive may carry a
        // different commit's source (e.g. a reused install cache), so this is
        // what keeps it correct. Files deleted since then linger; the next
        // install/build regenerates derived output.
        await sandbox.exec(
          checkoutSourceScript(input.source, WORKSPACE_DIR, true),
          {
            cwd: '/',
            timeout: SOURCE_TIMEOUT_MS,
            env: checkoutSourceEnv(input.source),
          }
        );
      } else {
        await sandbox.exec(checkoutSourceScript(input.source, WORKSPACE_DIR), {
          cwd: '/',
          timeout: SOURCE_TIMEOUT_MS,
          env: checkoutSourceEnv(input.source),
        });
      }

      for (const restored of inputs) {
        // Restore order defines how overlapping parent and child inputs compose.
        // eslint-disable-next-line no-await-in-loop
        await sandbox.restoreBackup(restored);
      }

      const proc = await sandbox.startProcess(
        `(${input.command}) > ${STDOUT_FILE} 2> ${STDERR_FILE}`,
        {
          cwd: resolveCwd(input.cwd),
          env: {
            CI: 'true',
            ...input.extraEnv,
          },
          autoCleanup: false,
        }
      );
      const { exitCode } = await proc.waitForExit(
        input.timeoutMs ?? COMMAND_TIMEOUT_MS
      );
      const preview = await readPreviews(sandbox);

      if (exitCode !== 0) {
        return { exitCode, logs: preview, preview };
      }

      const captured =
        outputPaths === undefined
          ? {
              snapshot: await sandbox.createBackup({
                dir: WORKSPACE_DIR,
                name: input.label,
                multipart: true,
                ttl: input.ttlSeconds,
              }),
            }
          : {
              outputs: await captureOutputs(sandbox, input, outputPaths),
            };
      const rawLogs = await readLogs(sandbox);
      const streams = [rawLogs.stdout, rawLogs.stderr].filter(
        (value): value is ReadableStream<Uint8Array> =>
          typeof value !== 'string'
      );
      if (streams.length === 0) {
        return { exitCode, logs: rawLogs, preview, ...captured };
      }

      let remainingStreams = streams.length;
      const releaseStream = async () => {
        remainingStreams -= 1;
        if (remainingStreams === 0) {
          await destroySandbox(sandbox);
        }
      };
      cleanupTransferredToStreams = true;
      return {
        exitCode,
        logs: {
          stdout:
            typeof rawLogs.stdout === 'string'
              ? rawLogs.stdout
              : withCleanup(rawLogs.stdout, releaseStream),
          stderr:
            typeof rawLogs.stderr === 'string'
              ? rawLogs.stderr
              : withCleanup(rawLogs.stderr, releaseStream),
        },
        preview,
        ...captured,
      };
    } finally {
      if (!cleanupTransferredToStreams) {
        await destroySandbox(sandbox);
      }
    }
  }
}

async function captureOutputs(
  sandbox: ReturnType<typeof getSandbox>,
  input: Pick<RunStepInput, 'label' | 'ttlSeconds'>,
  paths: string[]
): Promise<OutputHandle[]> {
  for (const path of paths) {
    // Validate all declarations before creating any backup so a missing later
    // output does not leave a partially captured result.
    // eslint-disable-next-line no-await-in-loop
    const result = await sandbox.exec(`test -d ${shellQuote(path)}`, {
      cwd: '/',
      timeout: 30_000,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `${input.label} did not produce output directory ${path}`
      );
    }
  }

  const outputs: OutputHandle[] = [];
  for (const [index, path] of paths.entries()) {
    // Backup creation is intentionally ordered to match output declarations.
    // eslint-disable-next-line no-await-in-loop
    const backup = await sandbox.createBackup({
      dir: path,
      name: `${input.label}-${index + 1}`,
      multipart: true,
      ttl: input.ttlSeconds,
    });
    outputs.push({
      id: backup.id,
      path,
      ...(backup.localBucket === undefined
        ? {}
        : { localBucket: backup.localBucket }),
    });
  }
  return outputs;
}

function toDirectoryBackup(input: OutputHandle): DirectoryBackup {
  if (!isWorkspaceOutputPath(input.path)) {
    throw new Error(
      `input path must be inside ${WORKSPACE_DIR}: ${input.path}`
    );
  }
  return {
    id: input.id,
    dir: input.path,
    ...(input.localBucket === undefined
      ? {}
      : { localBucket: input.localBucket }),
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function readLogs(sandbox: ReturnType<typeof getSandbox>) {
  const listing = await sandbox.listFiles('/tmp');
  const sizes = new Map(
    listing.files.map((file) => [file.absolutePath, file.size])
  );
  return {
    stdout: await readLog(sandbox, STDOUT_FILE, sizes.get(STDOUT_FILE) ?? 0),
    stderr: await readLog(sandbox, STDERR_FILE, sizes.get(STDERR_FILE) ?? 0),
  };
}

async function readLog(
  sandbox: ReturnType<typeof getSandbox>,
  file: string,
  size: number
): Promise<string | ReadableStream<Uint8Array>> {
  if (size > INLINE_LOG_BYTES) {
    return sandbox.readFileStream(file);
  }
  return (await sandbox.readFile(file, { encoding: 'utf-8' })).content;
}

async function readPreviews(sandbox: ReturnType<typeof getSandbox>) {
  const [stdout, stderr] = await Promise.all([
    readTail(sandbox, STDOUT_FILE),
    readTail(sandbox, STDERR_FILE),
  ]);
  return { stdout, stderr };
}

async function readTail(sandbox: ReturnType<typeof getSandbox>, file: string) {
  return (
    await sandbox.exec(`tail -c ${TAIL_BYTES} ${file} 2>/dev/null`, {
      cwd: '/',
      timeout: 30_000,
    })
  ).stdout;
}

function resolveCwd(cwd: string | undefined) {
  if (!cwd || cwd === '.' || cwd === './') {
    return WORKSPACE_DIR;
  }
  const normalized = posix.normalize(cwd);
  // Commands stay inside the snapshotted workspace so chained runners cannot
  // depend on filesystem state that lineage backups do not preserve.
  if (
    posix.isAbsolute(normalized) ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(`cwd must be inside ${WORKSPACE_DIR}: ${cwd}`);
  }
  return posix.join(WORKSPACE_DIR, normalized);
}

function withCleanup(
  stream: ReadableStream<Uint8Array>,
  release: () => Promise<void>
) {
  const reader = stream.getReader();
  let released = false;
  const releaseOnce = async () => {
    if (!released) {
      released = true;
      await release();
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          controller.close();
          await releaseOnce();
        } else {
          controller.enqueue(result.value);
        }
      } catch (error) {
        controller.error(error);
        await releaseOnce();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await releaseOnce();
      }
    },
  });
}

function createRunnerId(label: string) {
  return `${slugify(label).slice(0, 16)}-${crypto.randomUUID()}`;
}

async function destroySandbox(sandbox: ReturnType<typeof getSandbox>) {
  try {
    await sandbox.destroy();
  } catch (error) {
    console.error('Failed to destroy CI sandbox', { error });
  }
}
