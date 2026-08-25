import {
  artifactsFilesCacheKey,
  CIWorkflow,
  isCiRunnerFailure,
} from '@cloudflare/ci';
import type {
  CiContext,
  CiParams,
  CloudflareArtifacts,
  OutputHandle,
} from '@cloudflare/ci';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { getAgentByName } from 'agents';
import type { Bindings } from './env';
import { CiRunFailedWithFix, enrichFailure } from './src/healing/failures';
import { HealingAgent } from './src/healing/healer';

export class Healer extends HealingAgent {
  getModel() {
    return '@cf/moonshotai/kimi-k2.7-code';
  }
}

export class CI extends CIWorkflow<CloudflareArtifacts, Bindings> {
  protected async pipeline(
    event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    step: WorkflowStep,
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

    let dependencies: OutputHandle;
    try {
      const install = await ci.runner({
        name: 'install',
        command: 'npm ci',
        inputs: [source],
        outputs: [{ path: 'node_modules' }],
        key: dependenciesKey,
      });
      [dependencies] = install.outputs;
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
    } catch (failure) {
      if (!isCiRunnerFailure(failure)) {
        throw failure;
      }
      const baseBranch = event.payload.branch;
      if (!baseBranch) {
        throw new Error('Cannot heal a run without a base branch', {
          cause: failure,
        });
      }

      const healed = await step.do(
        'heal',
        { retries: { limit: 0, delay: 0 }, timeout: '5 hours' },
        async () => {
          const healer = await getAgentByName(
            this.env.HEALER,
            event.instanceId
          );
          using result = await healer.heal({
            failure: enrichFailure({ failure, event, baseBranch }),
            prompt: 'Fix every observed failure without weakening validation.',
          });
          const { branch, commit, steps } = result;
          return { branch, commit, steps };
        }
      );

      throw new CiRunFailedWithFix(failure, healed);
    }

    await ci.runner({
      name: 'deploy',
      command: 'npm exec wrangler deploy',
      inputs: [source, dependencies],
      cloudflareCredentials: {
        accountId: this.env.CLOUDFLARE_DEPLOY_ACCOUNT_ID,
      },
    });
  }
}
