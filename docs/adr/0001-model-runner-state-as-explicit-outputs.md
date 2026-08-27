---
status: accepted
---

# Model runner state as explicit outputs

CI runners exchange ordered output handles rather than inheriting an implicit workspace snapshot. Explicit outputs make filesystem dependencies and cache boundaries visible, permit a runner to reuse only the directories it declares, and allow overlapping inputs to compose deterministically in restore order; in exchange, pipelines must model source checkout and other shared state as ordinary runner outputs.
