# Cloudflare CI

A Cloudflare-native CI engine built on Workflows and Sandbox. The repository
root is the publishable `@cloudflare/ci` package; deployable Workers live under
[`examples/`](./examples/).

## Install

```sh
pnpm add @cloudflare/ci
```

`@cloudflare/ci` targets Cloudflare Workers and publishes TypeScript source for
Workers-aware bundlers such as Wrangler. It is not a directly executable Node.js
package. Workers importing `@cloudflare/ci/worker` must enable the
[`nodejs_compat`](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)
compatibility flag.

## Package API

Repository workflows import their authoring API from `@cloudflare/ci`:

```ts
import {
  CIWorkflow,
  isCiRunnerFailure,
  type CiContext,
  type CiParams,
  type CiRunnerFailureDiagnostics,
  type CiRunnerResult,
  type CloudflareArtifacts,
} from '@cloudflare/ci';
```

The package targets the Cloudflare Workers runtime directly. It intentionally
uses Workers modules and Cloudflare runtime libraries internally rather than
providing a Node.js-compatible build.

Reusable primitives needed by a deployable Worker entry point are exposed from
`@cloudflare/ci/worker`. The HTTP routes, queue handler, Wrangler configuration,
bindings, and concrete Workflow classes remain application code in each
example.

Runner commands execute inside retryable Workflow steps. Commands with external
side effects must therefore be idempotent, as required by Cloudflare Workflows.
`CiRunnerResult.logs` contains raw command output and is not secret-redacted;
only provider notification previews and failure messages are redacted.

## Explicit inputs and outputs

Each runner starts with an empty `/workspace`. Declare persistent directories as
outputs and pass their returned handles explicitly to later runners:

```ts
const checkout = await ci.checkout();
const [source] = checkout.outputs;

const install = await ci.runner({
  name: 'install',
  command: 'npm ci',
  inputs: [source],
  outputs: [{ path: 'node_modules' }],
  key: (ctx) => ctx.fileHash(['package.json', 'package-lock.json']),
});
const [dependencies] = install.outputs;

await ci.runner({
  name: 'test',
  command: 'npm test',
  inputs: [source, dependencies],
});
```

`ci.checkout()` resolves the workflow's Artifacts-shaped repository handle
inside its Workflow step, mints and revokes short-lived checkout credentials,
and returns a normal one-output runner result. The default instance
`getProvider(repoName)` returns `this.env.ARTIFACTS.get(repoName)` directly.

Input order controls overlapping restores: restore a parent output such as
`/workspace` before a child such as `/workspace/node_modules`. One resolved
string key identifies a runner's complete successful result. Returned output
handles remain independent, so downstream runners may consume any subset.

## Cache keys

A runner key receives a repository-aware context inside the runner's existing
Workflow step. Use `ctx.fileHash()` for exact files at the event revision and
`ctx.hash()` to compose strings with output identities:

```ts
const build = await ci.runner({
  name: 'build',
  command: 'npm run build',
  inputs: [source, dependencies],
  outputs: [{ path: 'dist' }],
  key: (ctx) => ctx.hash('build-v1', source, dependencies, 'production'),
});
```

Output handles contribute their stable semantic identity rather than their
random backup ID. `ctx.hash()` sorts canonical parts, so argument order does not
change the result. Callers choose which restored inputs invalidate a cache
without automatically coupling the key to every input.

A runner's `key` controls whether its successful result is reusable:

- no key and no outputs: always execute; persist nothing
- no key with outputs: always execute; return restorable handles without a manifest
- key with outputs: reuse or publish the complete ordered output manifest
- key without outputs: reuse or publish an empty completion manifest

Manifest lookup validates its schema, ordered paths, and TTL with one R2 read.
Backup existence and expiration are checked lazily by Sandbox when a downstream
runner restores a handle. Cache-hit logs are synthetic and do not replay the
original command output.

## Examples

- [`examples/artifacts`](./examples/artifacts/) is the primary Artifacts-first
  install and check pipeline.
- [`examples/github`](./examples/github/) adapts GitHub to the same repository
  handle shape for a signed-webhook install, check, and deploy pipeline.
- [`examples/self-healing`](./examples/self-healing/) adds an application-owned
  Healing Agent that consumes the package's neutral runner-failure diagnostics.

All examples are self-contained deployable Workers. The Healing Agent, its
tools, and its AI dependencies are not part of `@cloudflare/ci`.

## Develop

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm lint
pnpm format:check
pnpm build
```

Run an example's commands from its own directory. Each example has an independent
package manifest, lockfile, TypeScript configuration, and Wrangler configuration so
Cloudflare can deploy the example subdirectory directly.
The package publishes its TypeScript source directly and targets Workers-aware
bundlers rather than producing a Node.js-compatible `dist` build.

## License

Copyright 2026 Cloudflare, Inc. Licensed under the
[Apache License, Version 2.0](./LICENSE).

[Sandbox]: https://developers.cloudflare.com/sandbox/
