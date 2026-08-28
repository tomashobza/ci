import { Hono } from 'hono';
import { CiSandbox } from '@cloudflare/ci/worker';
import type { Bindings, Env } from '../env';

export { CiSandbox };
export { CI } from '../cloudflare.ci';

const app = new Hono<Env>();
app.get('/health', (c) => c.json({ ok: true }));

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
} satisfies ExportedHandler<Bindings>;
