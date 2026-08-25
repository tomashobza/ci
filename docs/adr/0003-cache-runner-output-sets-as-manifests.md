---
status: accepted
---

# Cache runner output sets as manifests

A runner has one caller-provided string key and publishes all of its output handles in one ordered manifest. Because one command always regenerates every declared output after any miss, per-output keys created misleading partial-hit states without enabling partial execution; a unified manifest makes skip behavior atomic while keeping each returned handle independently consumable downstream.
