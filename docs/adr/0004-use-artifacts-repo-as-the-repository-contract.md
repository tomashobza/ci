---
status: accepted
---

# Use ArtifactsRepo as the repository contract

The CI workflow treats the native Artifacts repository handle shape as its canonical source contract: the default instance `getProvider(repoName)` returns `env.ARTIFACTS.get(repoName)` directly, while `ci.checkout()` and cache-key file hashing resolve a fresh handle at each point of use so Workflow hibernation never retains it. Other source systems, including GitHub, live behind plugins that adapt remote and immutable object reads to the same minimal shape, avoiding a generic source-control abstraction in the Artifacts-first core.
