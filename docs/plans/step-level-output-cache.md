# Step-Level Output Cache Redesign

## Status

Complete. Runner caching uses one string key and one ordered manifest for the complete output set. Follow-up identity composition, outputless completion markers, and lazy validation are completed in [`cache-key-composition-and-completion-markers.md`](./cache-key-composition-and-completion-markers.md).

## Goal

Cache one runner execution as one ordered output set. The runner accepts one caller-resolved string key, while each returned output remains an independent handle that downstream runners may select and restore.

This replaces per-output keys because the current execution semantics are already atomic:

- One command produces every declared output.
- The command is skipped only when the complete output set is reusable.
- Any unavailable output reruns the command and regenerates every output.
- Outputs with genuinely independent invalidation requirements should be produced by separate runners.

## Proposed API

```ts
const dependenciesKey = await artifactsFilesCacheKey({
  artifacts: this.env.ARTIFACTS,
  repository: event.payload.repo,
  revision: event.payload.sha,
  files: ['package.json', 'package-lock.json'],
});

const install = await ci.runner({
  name: 'install',
  command: 'npm ci',
  inputs: [source],
  outputs: [{ path: 'node_modules' }],
  key: () => dependenciesKey,
});
```

Arbitrary values are supplied directly:

```ts
const clone = await ci.runner({
  name: 'clone',
  command: 'git clone ...',
  outputs: [{ path: './' }],
  key: () => event.payload.sha,
});
```

The public runner no longer accepts `{ value } | { files }`. Its anonymous key resolver always resolves to a string inside the runner Workflow step.

## Validation

- A non-empty output list requires a non-empty `key`.
- Supplying `key` without outputs is invalid.
- No outputs and no key means the command always executes and creates no backups.
- Output paths are ordered and workspace-relative.
- Duplicate or overlapping output paths remain legal; restore order defines composition.

## Resolved Manifest Key

The engine hashes a canonical value containing:

```ts
{
  version,
  repository,
  runnerName,
  command,
  normalizedCwd,
  sortedUniqueEnvironmentVariableNames,
  orderedNormalizedOutputPaths,
  key,
}
```

Properties:

- The repository namespace includes provider, owner, and repository.
- Refs are excluded so matching outputs can be reused across branches and tags.
- Environment values are excluded so rotating credentials do not force misses.
- Values that semantically affect output content must be represented in the caller-provided key.
- Changing the command, cwd, environment variable names, output paths, or output order invalidates the manifest.

## Unified Output Manifest

One deterministic R2 pointer represents the complete successful output set:

```ts
{
  version: 1,
  producedBySha: '...',
  createdAt: '...',
  outputs: [
    {
      backupId: '...',
      path: '/workspace/dist',
      localBucket: false,
    },
    {
      backupId: '...',
      path: '/workspace/generated-types',
      localBucket: false,
    },
  ],
}
```

The output archives remain separate Sandbox backups. The manifest only groups their handles for lookup and publication.

### Lookup

1. Read the manifest once using the resolved step key.
2. Validate its schema and ordered output paths against the current declaration.
3. Validate that every referenced backup exists and remains within its TTL.
4. Return all handles in declaration order only when every backup is usable.
5. Treat any malformed, missing, expired, or mismatched entry as one step-level miss.

There are no partial cache hits in the runner model.

### Publication

1. Execute the command successfully.
2. Validate every declared output directory.
3. Create every output backup.
4. Validate the generated handles.
5. Write one manifest pointer after all backups exist.

The final manifest write atomically publishes the output set. Backup creation itself is not transactional, so an interrupted execution may leave unreferenced archives for normal R2 lifecycle cleanup.

Concurrent publishers remain last-writer-wins. Since all referenced backups are immutable results of the same resolved step key, either complete manifest is reusable.

## Individual Consumption

A unified cache manifest does not merge output handles. Callers can still consume any subset:

```ts
const [dist, generatedTypes] = build.outputs;

await ci.runner({
  name: 'deploy',
  command: 'deploy ./dist',
  inputs: [dist],
});
```

The cache unit is the complete producer result; the consumption unit is one output handle.

## Artifacts File-Key Primitive

Export an Artifacts-specific helper with a signature similar to:

```ts
type ArtifactsFilesCacheKeyInput = {
  artifacts: Artifacts;
  repository: string;
  revision: string;
  files: string[];
};

function artifactsFilesCacheKey(
  input: ArtifactsFilesCacheKeyInput
): Promise<string>;
```

The helper:

1. Validates a non-empty list of exact repository-relative file paths.
2. Reads the immutable Artifacts commit and trees at `revision`.
3. Resolves every requested file to its Artifacts blob hash.
4. Fails when a file, commit, tree, or hash is unavailable.
5. Sorts and deduplicates paths.
6. Hashes canonical `path:blobHash` entries.
7. Returns a SHA-256 string.

This moves Artifacts-specific traversal out of generic runner orchestration. Other source providers can expose their own helpers while generic runner orchestration continues to receive only the resolved string.

After the legacy snapshot cache is removed, delete the generic source-provider `listTreeBlobs` cache hook if it has no remaining consumers.

## Workflow Durability

The follow-up design places asynchronous key resolution inside the runner's existing Workflow step. Callers provide an anonymous runner key resolver rather than creating a separate native step:

```ts
await ci.runner({
  name: 'install',
  command: 'npm ci',
  outputs: [{ path: 'node_modules' }],
  key: () =>
    artifactsFilesCacheKey({
      artifacts: this.env.ARTIFACTS,
      repository: event.payload.repo,
      revision: event.payload.sha,
      files: ['package.json', 'package-lock.json'],
    }),
});
```

Runner retries repeat key resolution, and resolver failures follow normal runner failure handling.

## Migration and Cleanup

- Replace `OutputDeclaration.key` with a string-or-resolver `RunnerOptions.key`.
- Simplify output declarations to path-only objects.
- Replace per-output pointer lookup/publication with one manifest lookup/publication.
- Remove partial-hit orchestration and terminology.
- Move Artifacts tree walking into the exported helper.
- Remove the `OutputKey` union and file-key resolution from generic cache code.
- Update examples and README to resolve file-derived strings before invoking a runner.
- Use a new cache-key/manifest version; old experimental per-output pointers do not require compatibility.

## Test Matrix

- Direct arbitrary string key.
- File helper stability across file order and duplicate paths.
- File helper changes when any blob hash changes.
- Missing file/commit/tree failures.
- Step fingerprint changes for command, cwd, environment variable names, output paths, output order, and caller key.
- Fingerprint stability across refs and rotating environment values.
- One manifest read on a hit.
- All handles returned in declaration order.
- Downstream consumption of only one handle from a cached set.
- Any missing or expired manifest backup causes a complete miss.
- No manifest publication after command or backup failure.
- One manifest write after all backups are created.
- Concurrent publication remains last-writer-wins.
