# Cache-Key Composition and Completion Markers

## Status

Complete. Output identities, runner-local key composition, completion manifests, and lazy restore validation are implemented and documented.

## Goal

Make cache dependencies explicit and composable without automatically invalidating a step for every restored input. Support keyed steps that produce no outputs, unkeyed steps that still produce transient output handles, and asynchronous cache-key resolution inside the runner's existing Workflow step.

## Decisions

- A step cache key remains a caller-provided string.
- Input handles are not automatically included in a step fingerprint.
- Output handles carry a stable semantic identity that callers can explicitly compose into later keys.
- A runner key receives a repository-aware context and returns a string or promise inside that runner's Workflow step.
- A keyed step may produce zero outputs; its empty manifest records successful completion.
- A step without a key always executes, even when it produces outputs.
- Cache lookup validates the manifest but does not eagerly verify every Sandbox backup archive.

## Output Identity

Sandbox `DirectoryBackup` handles contain a random backup ID, destination path, and optional local-storage flag. They do not expose a stable content hash. R2 archive ETags are also not a suitable semantic identity because multipart ETags are not content hashes and archive bytes may include nondeterministic metadata.

Add an opaque identity to every public output handle:

```ts
type OutputHandle = {
  id: string;
  path: string;
  identity: string;
  localBucket?: boolean;
};
```

The identity describes declared lineage, not a byte-for-byte hash of the archive.

### Keyed producer

For a step with a resolved manifest key, derive each identity from:

```ts
hash({
  version,
  producerManifestKey,
  outputIndex,
  normalizedOutputPath,
});
```

The identity remains stable whether the producer executed or reused its manifest.

### Unkeyed producer

An unkeyed producer runs every time and has no stable manifest identity. Derive its output identity from:

```ts
hash({
  version,
  backupId,
  outputIndex,
  normalizedOutputPath,
});
```

Because the backup ID is random, composing an unkeyed output into a downstream key deliberately causes a downstream miss on the next run.

### Manifest storage

Store each output identity in the manifest so a cache hit returns the same handles and identities as the original execution:

```ts
{
  outputs: [
    {
      backupId: '...',
      path: '/workspace/dist',
      identity: '...',
      localBucket: false,
    },
  ],
}
```

## Explicit Key Composition

Automatically hashing every restored input would over-invalidate narrow caches. For example, an install step restores the complete source tree but should usually invalidate `node_modules` only when package metadata changes—not whenever any source file changes.

Use explicit composition instead.

### Dependency install

```ts
const install = await ci.runner({
  name: 'install',
  command: 'npm ci',
  inputs: [source],
  outputs: [{ path: 'node_modules' }],
  key: (ctx) => ctx.fileHash(['package.json', 'package-lock.json']),
});
```

The source handle is restored but intentionally not included in the cache key.

### Build depending on source and dependencies

```ts
const build = await ci.runner({
  name: 'build',
  command: 'npm run build',
  inputs: [source, dependencies],
  outputs: [{ path: 'dist' }],
  key: (ctx) => ctx.hash('build-v1', source, dependencies),
});
```

### Combining existing strings

```ts
const deploy = await ci.runner({
  name: 'deploy',
  command: 'deploy',
  key: (ctx) => ctx.hash('deploy-v1', buildKey, deploymentConfigurationKey),
});
```

Strings are treated as explicit key material. Output handles contribute only their opaque `identity`, never their random backup ID.

## Runner Key API

Public type:

```ts
type CacheKeyContext = {
  hash(...parts: Array<string | OutputHandle>): Promise<string>;
  fileHash(files: string[]): Promise<string>;
};

type RunnerCacheKey = (context: CacheKeyContext) => string | Promise<string>;

type RunnerOptions = {
  // ...
  key?: RunnerCacheKey;
};
```

Behavior:

1. Absence of `key` disables cross-run caching for the step.
2. The engine invokes the key function with a repository-aware context inside the runner's existing Workflow step before cache lookup.
3. `ctx.fileHash()` hashes exact files from the event repository and revision through `getProvider()`.
4. `ctx.hash()` composes strings with output identities, never backup IDs, and sorts canonical parts so argument order is irrelevant.
5. Generic runner orchestration combines the resolved string with runner name, command, cwd, environment names, and ordered output paths, then hashes the canonical value.

A direct revision remains concise:

```ts
key: () => revision,
```

A resolver failure fails the enclosing runner Workflow step before cache lookup or command execution. It therefore follows normal runner failure handling, including `CiRunnerFailure` wrapping.

## Step Cache Modes

### No key, no outputs

```ts
await ci.runner({ name: 'test', command: 'npm test' });
```

- Always executes.
- Creates no backups.
- Writes no manifest.
- Returns `outputs: []` and `skipped: false`.

### No key, with outputs

```ts
const result = await ci.runner({
  name: 'package-once',
  command: 'npm pack',
  outputs: [{ path: 'package' }],
});
```

- Always executes.
- Creates restorable output backups for this workflow.
- Writes no cross-run manifest.
- Returns output handles with backup-derived, unstable identities.

### Key, with outputs

```ts
const result = await ci.runner({
  name: 'build',
  command: 'npm run build',
  outputs: [{ path: 'dist' }],
  key: () => buildKey,
});
```

- Reuses the complete manifest when valid.
- Otherwise executes, creates backups, derives stable identities, and publishes one manifest.

### Key, no outputs

```ts
const result = await ci.runner({
  name: 'integration-check',
  command: 'npm run integration',
  key: () => integrationKey,
});
```

- Reuses a valid completion marker and skips the command.
- On success, publishes a manifest with `outputs: []`.
- Returns `outputs: []` whether executed or skipped.

This is how a keyed step remembers successful completion across workflow instances. Without an empty manifest, there would be no persistent distinction between “never executed” and “already succeeded.”

## Manifest TTL

An empty completion manifest has no Sandbox backup metadata from which to infer expiration. Store retention directly in every manifest:

```ts
{
  version: 3,
  producedBySha: '...',
  createdAt: '...',
  ttlSeconds: 2_592_000,
  outputs: [],
}
```

Lookup validates:

```text
createdAt + ttlSeconds > now + safety buffer
```

The same retention value applies to:

- manifest validity
- generated Sandbox output backup TTLs

The current `outputRetentionSeconds` name is awkward for outputless completion markers. Before implementation, choose whether to:

- retain it temporarily to minimize API churn, or
- rename it to the more general `retentionSeconds`.

## Lazy Backup Validation

Manifest lookup will validate only:

- JSON/schema
- manifest version
- manifest TTL
- ordered output count and paths
- output identities and handle shape

It will not read every backup’s `meta.json` or `HEAD` every archive.

Consequences:

- A cache hit requires one manifest read rather than one manifest read plus two R2 operations per output.
- Missing or expired backups fail when a consumer calls Sandbox restore.
- A terminal cached output that is never consumed may appear successful even if its archive was externally deleted.
- Sandbox remains the source of truth for backup existence and expiration.

Publication trusts successful `createBackup()` calls, validates handle shape and order, then writes one manifest. Interrupted executions may leave unreferenced archives for R2 lifecycle cleanup.

## Implementation Phases

### Phase A: Output identities and key composition — complete

- Add `identity` to `OutputHandle` and manifest entries.
- Derive stable identities for keyed outputs.
- Derive backup-based identities for unkeyed outputs.
- Add canonical key-part hashing.
- Add repository-aware string-or-promise runner key resolvers.
- Update workflow and failure serialization tests.

### Phase B: Cache modes and lazy manifests — complete

- Permit keys on steps without outputs.
- Permit outputs without keys.
- Publish empty completion manifests.
- Add manifest TTL.
- Remove eager backup metadata and archive checks.
- Let Sandbox restore report unavailable backups.
- Update cache and orchestration tests.

### Phase C: Consumers and documentation — complete

- Resolve Artifacts file keys through `ctx.fileHash()` in examples.
- Compose source/dependency identities for example build keys where useful.
- Update README and API exports.
- Update the step-level cache plan and ADR consequences.

## Test Matrix

### Output identity

- Keyed output identity is stable across execution and cache reuse.
- Different producer keys, output paths, or output indexes change identity.
- Unkeyed regenerated outputs receive different identities.
- Manifest hits preserve ordered identities.

### Runner key resolvers

- Return a string or promise from a repository-aware function.
- Execute inside the enclosing runner Workflow step.
- Resolve exact repository files with `ctx.fileHash()`.
- Compose output identities with order-independent `ctx.hash()` without backup IDs.
- Resolver failures follow runner failure handling.
- Blank resolved strings are rejected by runner orchestration.

### Cache modes

- No key/no outputs always executes without backups.
- No key/outputs always executes and writes no manifest.
- Key/outputs can skip and return handles.
- Key/no outputs can skip and return an empty array.
- Empty completion manifests expire according to manifest TTL.

### Lazy restore

- Manifest hit performs no backup metadata or archive reads.
- Invalid or expired manifests miss.
- Missing backup archives are returned as handles and fail only at Sandbox restore.
- Publication performs one manifest write after successful backup creation.

## Deferred Features

- **Retry without cache**: a CI-specific retry/replay option that bypasses cache lookup.
- **Cross-workflow sharing**: an explicit scope option that can omit runner/workflow name isolation when users deliberately want broader sharing.
- **Targeted Artifacts traversal**: resolve only requested exact paths while memoizing shared parent trees instead of walking the complete commit tree.
- **Cached logs**: persist and replay original logs instead of synthetic cache-hit messages.
- **Orphan cleanup**: eagerly remove unreferenced backups rather than relying only on R2 lifecycle rules.
- **True content hashes**: use a Sandbox-provided backup content digest if the SDK exposes a stable one in the future.
