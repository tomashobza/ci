---
status: accepted
---

# Cache runner output sets as manifests

A runner has one caller-provided string key and publishes all of its output handles in one ordered manifest. Because one command always regenerates every declared output after any miss, per-output keys created misleading partial-hit states without enabling partial execution; a unified manifest makes skip behavior atomic while keeping each returned handle independently consumable downstream.

Keyed outputless steps publish empty completion manifests, while unkeyed steps always execute and publish no manifest. Output handles carry semantic producer identities that callers compose explicitly into strings returned by anonymous runner key resolvers. Manifest lookup validates its own TTL and shape but defers backup availability checks to Sandbox restore.
