import { artifactsFilesCacheKey, CIWorkflow } from '@cloudflare/ci';
import type { CiContext, CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Bindings } from './env';

// The repository this pipeline builds is scoped by the `triggers.events` filter
// in wrangler.jsonc, so no `getProvider()` override is needed here. To restrict
// the pipeline to a specific source at the application level as well, override
// `getProvider()` to return `cloudflareArtifacts({ owner, repo })`.
export class CI extends CIWorkflow<CloudflareArtifacts, Bindings> {
  protected async pipeline(
    event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
    const checkout = await ci.runner({
      name: 'checkout',
      command: [
        'git init -q .',
        'git remote add origin "$ARTIFACTS_REMOTE"',
        'git -c http.extraHeader="Authorization: Bearer $ARTIFACTS_TOKEN" fetch --depth=1 origin "$REVISION"',
        'git checkout --detach FETCH_HEAD',
      ].join(' && '),
      env: { REVISION: event.payload.sha },
      sourceControlCredentials: true,
      outputs: [{ path: './' }],
      key: event.payload.sha,
    });
    const [source] = checkout.outputs;

    const dependenciesKey = await artifactsFilesCacheKey({
      artifacts: this.env.ARTIFACTS,
      repository: event.payload.repo,
      revision: event.payload.sha,
      files: ['package.json', 'package-lock.json'],
    });
    const install = await ci.runner({
      name: 'install',
      command: 'npm ci',
      inputs: [source],
      outputs: [{ path: 'node_modules' }],
      key: dependenciesKey,
    });
    const [dependencies] = install.outputs;
    const workspace = [source, dependencies];

    await Promise.all([
      ci.runner({
        name: 'lint',
        command: 'npm run lint',
        inputs: workspace,
      }),
      ci.runner({
        name: 'test',
        command: 'npm run test',
        inputs: workspace,
      }),
      ci.runner({
        name: 'typecheck',
        command: 'npm run typecheck',
        inputs: workspace,
      }),
      ci.runner({
        name: 'build',
        command: 'npm run build',
        inputs: workspace,
      }),
    ]);

    await ci.runner({
      name: 'deploy',
      command: 'npm exec wrangler deploy',
      inputs: workspace,
      cloudflareCredentials: {
        accountId: this.env.CLOUDFLARE_DEPLOY_ACCOUNT_ID,
      },
    });
  }
}
