# Cloudflare CI

Cloudflare CI models durable, sandboxed pipeline execution and the filesystem data that flows between its runners.

## Language

**Output Declaration**:
A runner's promise to produce a directory identified by a cache key.
_Avoid_: Cache declaration, snapshot configuration

**Output Handle**:
A durable reference to one declared output that can be passed between runners.
_Avoid_: Workspace snapshot, cache pointer, artifact

**Input**:
An output handle consumed by a runner as part of its initial filesystem state.
_Avoid_: Inherited snapshot, lineage

**Output Cache Entry**:
A reusable association between a resolved output key and an output handle.
_Avoid_: Snapshot cache
