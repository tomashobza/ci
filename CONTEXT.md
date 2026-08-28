# Cloudflare CI

Cloudflare CI models durable, sandboxed pipeline execution and the filesystem data that flows between its runners.

## Language

**Output Declaration**:
A runner's promise to produce a directory as part of its successful result.
_Avoid_: Cache declaration, snapshot configuration

**Output Handle**:
A durable reference to one declared output, including its restore location and semantic identity, that can be passed between runners.
_Avoid_: Workspace snapshot, cache pointer, artifact

**Output Identity**:
An opaque lineage hash derived from a producer key or backup identity, used explicitly when composing downstream cache keys.
_Avoid_: Backup ID, archive checksum, content hash

**Output Key**:
A caller-declared string identifying a runner's complete output set, reusable across repository refs when it and the runner's stable execution parameters are unchanged.
_Avoid_: Per-output key, branch cache key, snapshot fingerprint

**Output Manifest**:
An ordered collection of output handles published and reused as one runner result; an empty manifest records successful completion of a keyed outputless step.
_Avoid_: Output pointer set, partial cache result

**Repository Handle**:
An ArtifactsRepo-shaped object that exposes immutable commit/tree reads and optional access tokens; non-Artifact sources adapt to this shape.
_Avoid_: Source-control adapter, generic provider

**Checkout**:
A repository-backed runner that materializes the event source as one explicit output handle.
_Avoid_: Implicit source overlay, inherited source

**Input**:
An output handle consumed by a runner as part of its initial filesystem state.
_Avoid_: Inherited snapshot, lineage

**Output Cache Entry**:
A reusable association between a resolved step key and an output manifest.
_Avoid_: Per-output cache entry, snapshot cache
