# Artifacts Example

A minimal Artifacts-first CI Worker. `CIWorkflow.getProvider()` returns the
native `ArtifactsRepo` handle, `ci.checkout()` materializes source explicitly,
and `ctx.fileHash()` hashes exact files through that handle.

Configure the Artifacts namespace, repository trigger, account ID, and backup
bucket in `wrangler.jsonc`. Then create the backup bucket and set:

```sh
pnpm exec wrangler secret put R2_ACCESS_KEY_ID
pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY
```

Run:

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm deploy
```
