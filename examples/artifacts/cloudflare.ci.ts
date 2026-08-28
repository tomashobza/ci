import { CIWorkflow } from '@cloudflare/ci';
import type { CiContext, CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Bindings } from './env';

export class CI extends CIWorkflow<CloudflareArtifacts, Bindings> {
  // Optional: this is the default implementation, shown to make the native
  // ArtifactsRepo provider contract explicit.
  override getProvider(repoName: string) {
    return this.env.ARTIFACTS.get(repoName);
  }

  protected async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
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
      ci.runner({ name: 'lint', command: 'npm run lint', inputs: workspace }),
      ci.runner({ name: 'test', command: 'npm run test', inputs: workspace }),
      ci.runner({
        name: 'typecheck',
        command: 'npm run typecheck',
        inputs: workspace,
      }),
      ci.runner({ name: 'build', command: 'npm run build', inputs: workspace }),
    ]);
  }
}
