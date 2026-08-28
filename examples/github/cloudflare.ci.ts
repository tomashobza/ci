import { CIWorkflow } from '@cloudflare/ci';
import { github, githubRepository } from '@cloudflare/ci/worker/source-control';
import type { CiContext, CiParams, GitHub } from '@cloudflare/ci';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Bindings } from './env';

// The repository webhook scopes incoming events. Pass { owner, repo } here as
// an additional application-level restriction when sharing a webhook secret.
export const sourceControl = github();

export class CI extends CIWorkflow<GitHub, Bindings> {
  protected override getProvider(repoName: string, owner: string) {
    return Promise.resolve(githubRepository({ owner, repo: repoName }));
  }

  protected override getRepositoryRemote(repoName: string, owner: string) {
    return `https://github.com/${owner}/${repoName}.git`;
  }

  protected async pipeline(
    _event: WorkflowEvent<CiParams<GitHub>>,
    _step: WorkflowStep,
    ci: CiContext
  ): Promise<void> {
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
