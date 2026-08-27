// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CloudflareArtifacts } from '../pipeline';
import type { SourceControlRepositoryFilter } from '../source-control-adapter';
import type { Bindings } from '../env';
import {
  SourceControlProvider,
  type SourceControlEvent,
  type SourceControlEventInput,
  type SourceControlSource,
} from '../source-control';
import { artifactsFilesCacheKey } from './cache-key';
import {
  mapArtifactsPushEventToCiParams,
  parseArtifactsPushEvent,
} from './events';

const SOURCE_TOKEN_TTL_SECONDS = 60 * 60;

export class CloudflareArtifactsSourceControlProvider extends SourceControlProvider<CloudflareArtifacts> {
  constructor(
    private readonly env: Pick<Bindings, 'ARTIFACTS' | 'CLOUDFLARE_ACCOUNT_ID'>,
    private readonly repository: SourceControlRepositoryFilter
  ) {
    super();
  }

  /**
   * Converts an Artifacts push into a pipeline event.
   * Ignores unmatched repositories and unsupported or deleted refs.
   */
  async receiveEvent({
    body,
  }: SourceControlEventInput): Promise<SourceControlEvent<CloudflareArtifacts> | null> {
    const event = parseArtifactsPushEvent(body);
    if (!event) {
      return null;
    }
    if (
      !this.matchesRepository(event.source.namespace, event.source.repoName)
    ) {
      return null;
    }
    const params = mapArtifactsPushEventToCiParams(event);
    if (!params) {
      return null;
    }
    return {
      type: 'run',
      params,
    };
  }

  /** Returns checkout data with a repository-scoped, one-hour read token. */
  async getSourceCheckout(source: SourceControlSource) {
    const { remote, token } = await this.getRepoAccess(source);
    return { kind: 'git' as const, remote, token, sha: source.sha };
  }

  fileHash(source: SourceControlSource, files: string[]) {
    this.assertNamespace(source);
    return artifactsFilesCacheKey({
      artifacts: this.env.ARTIFACTS,
      repository: source.repo,
      revision: source.sha,
      files,
    });
  }

  /** Returns a repository-scoped, one-hour write token. */
  getPushCredentials(source: SourceControlSource) {
    return this.getRepoAccess(source, 'write');
  }

  private async getRepoAccess(
    source: SourceControlSource,
    scope: 'read' | 'write' = 'read'
  ) {
    const namespace = this.assertNamespace(source);
    const repo = await this.getRepo(namespace, source.repo);
    const token = await repo.createToken(scope, SOURCE_TOKEN_TTL_SECONDS);
    return {
      remote: this.repoRemote(namespace, source.repo),
      token: token.plaintext,
    };
  }

  private assertNamespace(source: SourceControlSource) {
    const namespace = parseProviderData(source.providerData).namespace;
    if (namespace !== source.owner) {
      throw new Error(`Unsupported Artifacts namespace: ${namespace}`);
    }
    this.assertRepository(namespace, source.repo);
    return namespace;
  }

  private async getRepo(namespace: string, repo: string) {
    this.assertRepository(namespace, repo);
    return this.env.ARTIFACTS.get(repo);
  }

  private repoRemote(namespace: string, repo: string) {
    if (!/^[a-f\d]{32}$/i.test(this.env.CLOUDFLARE_ACCOUNT_ID)) {
      throw new Error('Invalid Cloudflare account ID');
    }
    return `https://${this.env.CLOUDFLARE_ACCOUNT_ID}.artifacts.cloudflare.net/git/${namespace}/${repo}.git`;
  }

  private assertRepository(owner: string, repo: string) {
    if (!this.matchesRepository(owner, repo)) {
      throw new Error(`Unsupported Artifacts repository: ${owner}/${repo}`);
    }
  }

  private matchesRepository(owner: string, repo: string) {
    return (
      (this.repository.owner === undefined ||
        owner === this.repository.owner) &&
      (this.repository.repo === undefined || repo === this.repository.repo)
    );
  }
}

function parseProviderData(
  value: unknown
): CloudflareArtifacts['providerData'] {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('namespace' in value) ||
    typeof value.namespace !== 'string'
  ) {
    throw new Error('Missing Artifacts namespace');
  }
  return { namespace: value.namespace };
}
