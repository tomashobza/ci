# Cloudflare CI

Cloudflare CI models durable, sandboxed pipeline execution and the filesystem data that flows between its runners.

## Language

**Output Declaration**:
A runner's promise to produce a directory identified by a cache key.
_Avoid_: Cache declaration, snapshot configuration

**Output Handle**:
A durable reference to one declared output that can be passed between runners.
_Avoid_: Workspace snapshot, cache pointer, artifact

**Output Key**:
A caller-declared string identifying a runner's complete output set, reusable across repository refs when it and the runner's stable execution parameters are unchanged.
_Avoid_: Per-output key, branch cache key, snapshot fingerprint

**Output Manifest**:
An ordered collection of output handles published and reused as one runner result.
_Avoid_: Output pointer set, partial cache result

**Input**:
An output handle consumed by a runner as part of its initial filesystem state.
_Avoid_: Inherited snapshot, lineage

**Output Cache Entry**:
A reusable association between a resolved output key and an output handle.
_Avoid_: Snapshot cache
