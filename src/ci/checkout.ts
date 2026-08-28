// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { RepositoryHandle } from '../repository';

const CHECKOUT_TOKEN_TTL_SECONDS = 60 * 60;

export const CHECKOUT_COMMAND = [
  'git init -q .',
  'git remote add origin "$SOURCE_CONTROL_REMOTE"',
  'if [ -n "${SOURCE_CONTROL_TOKEN:-}" ]; then git -c http.extraHeader="Authorization: Bearer $SOURCE_CONTROL_TOKEN" fetch --depth=1 origin "$SOURCE_CONTROL_REVISION"; else git fetch --depth=1 origin "$SOURCE_CONTROL_REVISION"; fi',
  'git checkout --detach FETCH_HEAD',
  'rm -rf .git',
].join(' && ');

export type PreparedCheckoutRunner = {
  env: Record<string, string>;
  revokeCredentials(): Promise<void>;
};

/** Resolves checkout credentials from an Artifacts-shaped repository handle. */
export async function prepareCheckoutRunner(
  repository: RepositoryHandle,
  revision: string
): Promise<PreparedCheckoutRunner> {
  const { remote } = await repository.info();
  const token = await repository.createToken?.(
    'read',
    CHECKOUT_TOKEN_TTL_SECONDS
  );
  return {
    env: {
      SOURCE_CONTROL_REMOTE: remote,
      SOURCE_CONTROL_REVISION: revision,
      ...(token ? { SOURCE_CONTROL_TOKEN: token.plaintext } : {}),
    },
    async revokeCredentials() {
      if (token && repository.revokeToken) {
        await repository.revokeToken(token.id);
      }
    },
  };
}
