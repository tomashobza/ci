# Explicit Step Outputs and Caching Plan

## Status

Complete. Explicit inputs and outputs are the only CI workflow model. The per-output cache-key shape documented below was subsequently replaced by the completed step-level manifest design in [`step-level-output-cache.md`](./step-level-output-cache.md).

## Goal

Replace implicit workspace snapshots and snapshot-specific caching with an explicit dataflow model:

- A runner declares zero or more output paths and a cache key for each output.
- A successful runner returns an ordered list of output handles.
- Another runner can consume an ordered list of handles, restoring them into its container in that order.
- A runner is skipped only when all of its declared outputs are valid cache hits.
- Source checkout is represented by an ordinary runner output rather than special workspace behavior.

## Proposed authoring API

```ts
type OutputKey = { value: string } | { files: string[] };

type OutputSpec = {
  path: string;
  key: OutputKey;
};

type RunnerOptions = {
  name: string;
  command: string;
  inputs?: OutputHandle[];
  outputs?: OutputSpec[];
  // Existing env, config, and credential fields.
};

type CiRunnerResult = {
  exitCode: number;
  logs: CiRunnerLogs;
  outputs: OutputHandle[];
  skipped: boolean;
};
```

An `OutputHandle` is a serializable, opaque reference to a directory backup. Internally it may use Sandbox's `DirectoryBackup`, but workspace snapshots and cache pointers are no longer part of the public model.

## Example

```ts
const token = await this.env.ARTIFACTS.createToken('read', 120);

const clone = await ci.runner({
  name: 'clone',
  command: `
    git -c http.extraHeader="Authorization: Bearer $TOKEN" clone "$REPOSITORY_URL" .
  `,
  env: {
    TOKEN: token.plaintext,
    REPOSITORY_URL: repositoryUrl,
    REVISION: event.payload.payload.after,
  },
  outputs: [
    {
      path: './',
      key: { value: event.payload.payload.after },
    },
  ],
});

await this.env.ARTIFACTS.revokeToken(token.id);

const [source] = clone.outputs;

const install = await ci.runner({
  name: 'install',
  command: 'npm ci',
  inputs: [source],
  outputs: [
    {
      path: 'node_modules',
      key: { files: ['package.json', 'package-lock.json'] },
    },
  ],
});

const [dependencies] = install.outputs;

await ci.runner({
  name: 'test',
  command: 'npm test',
  inputs: [source, dependencies],
});
```

Restoring `source` before `dependencies` is significant: the `/workspace` parent is restored first, then `/workspace/node_modules` is overlaid onto it.

## Execution semantics

1. Resolve and look up every declared output key.
2. If all outputs are valid cache hits:
   - Do not start a sandbox.
   - Do not restore inputs.
   - Do not execute the command.
   - Return the cached handles in declaration order.
3. If any output misses:
   - Start a fresh sandbox.
   - Restore `inputs` sequentially in array order.
   - Execute the command.
   - Back up every declared output path.
   - Publish every generated handle under its resolved cache key.
   - Return generated handles in output declaration order.
4. A runner with no outputs always executes and returns `outputs: []`.
5. A failed command does not produce or publish outputs.

On a partial cache hit, existing hit outputs are not restored before execution. The command regenerates and republishes all declared outputs so a result never combines outputs from separate executions.

## Path semantics

Output paths are relative to `/workspace`:

- `./` resolves to `/workspace`.
- `node_modules` resolves to `/workspace/node_modules`.
- Absolute paths and paths escaping through `..` are rejected.

Inputs retain their destination path. Restoring inputs in array order defines conflict resolution. This is particularly important for overlapping parent and child outputs.

## Cache-key semantics

### Key forms

- `{ value: string }` uses caller-controlled key material.
- `{ files: string[] }` derives key material from immutable Artifacts blob hashes at the workflow event's commit.

Resolved cache address inputs:

- source-control provider and repository
- runner name
- command
- normalized cwd
- sorted environment variable names, but not their values
- normalized output path
- explicit key material

Stable execution parameters prevent stale reuse when a step definition changes. Environment values are excluded because short-lived credentials rotate between runs; values that semantically affect output content must be represented by the explicit key.

### File keys

Recommended behavior:

- Paths are exact repository-relative files, not globs.
- Empty file lists are invalid.
- Missing files are errors.
- Failure to obtain an Artifacts blob hash is an error rather than an uncached fallback.
- File order does not affect the resolved key.
- The fingerprint includes both each path and its blob hash.

### Repository scope

Outputs are shared across refs in the same repository. If two branches resolve the same explicit key and stable execution fingerprint, they reuse the same output. Pipeline authors are responsible for declaring every source file or value that can affect an output.

## Result and notification semantics

`CiRunnerResult.skipped` is true only when every declared output was reused and the command was not executed.

Provider notifications can retain their existing boolean `cacheHit` field:

- all outputs hit and command skipped: `cacheHit: true`
- partial hit, complete miss, or no outputs: `cacheHit: false`

Synthetic logs may describe an all-hit skip because there is no original command output to replay.

## Failure semantics

A failed runner should retain its ordered `inputs` in failure diagnostics instead of one inherited workspace snapshot. This lets self-healing reconstruct the runner's pre-command filesystem by restoring the same handles in the same order.

This preserves the useful part of the existing failure snapshot behavior: the inherited pre-command state, not mutations made by the failed command.

## Retention

Rename `snapshotRetentionSeconds` to `outputRetentionSeconds` and apply it to every generated output backup. The existing 30-day engine default can remain initially.

## Original implementation impact

The replaced implementation was based on one `/workspace` snapshot per successful runner:

- `src/pipeline/types.ts` exposes `snapshot`, `cachePointer`, `cache`, and chained `result.runner()`.
- `src/pipeline/ci-workflow.ts` passes the preceding snapshot implicitly.
- `src/ci/capabilities.ts` skips a command based on one workspace cache.
- `src/ci/cache.ts` only accepts backups rooted at `/workspace`.
- `src/ci/runners/sandbox.ts` implicitly checks out source, restores one snapshot, and creates one workspace backup.
- `src/pipeline/failures.ts` stores the inherited snapshot for recovery.
- `examples/self-healing` reconstructs its sandbox from that snapshot.
- Both example pipelines use chained runners and implicit checkout.

This is therefore an execution-model change, not only a cache API rename.

## Implementation phases

### Phase 1: Model and cache-key foundation — complete

No workflow behavior changes.

- Establish the domain terms:
  - **Output declaration**: `{ path, key }`
  - **Output handle**: durable reference returned by a runner
  - **Input**: output handle restored into another runner
  - **Output cache entry**: resolved key pointing to one output handle
- Add internal types for value keys, file keys, declarations, and handles.
- Add workspace-relative path normalization and traversal rejection.
- Implement deterministic value and file key resolution.
- Generalize cache-pointer validation to safe paths under `/workspace`.
- Record the architectural decision replacing implicit workspace lineage with explicit dataflow.

Review scope: types, pure key/path logic, cache storage schema, and focused tests.

### Phase 2: Sandbox input/output primitives — complete

Teach `SandboxRunner` the new filesystem behavior while retaining old orchestration temporarily.

- Restore zero or more handles sequentially.
- Remove the assumption that only one `/workspace` snapshot can be restored.
- Capture zero or more output paths after success.
- Preserve declaration order in returned handles.
- Validate missing or invalid output paths with useful errors.
- Keep source checkout support temporarily to isolate this phase.

Tests:

- parent then child restoration
- input-order conflicts
- multiple and overlapping outputs
- `./` and nested output paths
- traversal rejection
- no output backups after command failure
- missing declared output path
- ordered returned handles

Review scope: primarily `src/ci/runners/`.

### Phase 3: Multi-output cache orchestration — complete

Add the new execution path internally without changing `CIWorkflow`'s authoring API yet.

- Resolve every output key before launching a sandbox.
- Look up outputs concurrently where safe while preserving declaration order.
- Skip only when all outputs hit.
- On any miss, execute and regenerate all outputs.
- Publish pointers only after successful execution and backup creation.
- Return generated and reused handles through the same result shape.
- Update notification internals for all-hit versus executed behavior.
- Preserve log streaming and secret redaction.

Tests:

- zero outputs always executes
- one output hit skips
- multiple outputs all hit skip
- partial hit executes and replaces all outputs
- malformed, expired, or missing backup is a miss
- failed commands publish nothing
- output backup or publication failure fails the step
- concurrent publishers remain safe under last-writer-wins behavior

Review scope: capabilities, cache orchestration, notifications, and focused tests.

### Phase 4: Public API cutover — complete

Switch workflows to the explicit contract.

- Add `RunnerOptions.inputs` and `RunnerOptions.outputs`.
- Return `CiRunnerResult.outputs` and `CiRunnerResult.skipped`.
- Remove:
  - `RunnerOptions.cache`
  - `CiRunnerResult.snapshot`
  - `CiRunnerResult.cachePointer`
  - `CiRunnerResult.runner()`
  - implicit inherited snapshots
- Stop implicit source checkout and source overlay.
- Start each executed command in a fresh `/workspace` populated only by its inputs.
- Pass explicit inputs and output declarations through `step.do`.
- Replace failure `snapshot` metadata with ordered failure `inputs`.

Review scope: public types and workflow orchestration. This is the main breaking-change phase.

### Phase 5: Consumers, cleanup, and documentation — complete

- Migrate both example pipelines.
- Update self-healing to restore ordered failure inputs.
- Remove old snapshot-cache and compatibility code.
- Remove unused implicit-checkout plumbing where appropriate.
- Rename snapshot-oriented retention settings.
- Update package exports and README.
- Run test, typecheck, lint, format, and build checks.

Review scope: downstream migrations and dead-code removal, separate from the engine cutover.

## Adopted decisions

1. Remove implicit source checkout entirely; steps see only declared inputs.
2. On any output cache miss, run the command and regenerate all outputs.
3. Share outputs across repository refs, and fingerprint runner name, command, cwd, environment variable names, output path, and explicit key material.
4. Treat `files` as exact paths and fail when paths or blob hashes are unavailable.
5. Expose `skipped` on the public result.
6. Rename retention configuration to `outputRetentionSeconds`.
