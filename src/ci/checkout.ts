// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { SourceControlCheckout } from '../source-control';

export type PreparedCheckoutRunner = {
  command: string;
  env: Record<string, string>;
};

/** Converts provider checkout credentials into an explicit runner command. */
export function prepareCheckoutRunner(
  checkout: SourceControlCheckout
): PreparedCheckoutRunner {
  if (checkout.kind === 'archive') {
    return {
      command:
        'curl --connect-timeout 10 --max-time 300 --fail --silent --show-error --location "$SOURCE_ARCHIVE_URL" | tar -xz --strip-components=1 -C .',
      env: { SOURCE_ARCHIVE_URL: checkout.url },
    };
  }
  return {
    command: [
      'git init -q .',
      'git remote add origin "$SOURCE_CONTROL_REMOTE"',
      'git -c http.extraHeader="Authorization: Bearer $SOURCE_CONTROL_TOKEN" fetch --depth=1 origin "$SOURCE_CONTROL_REVISION"',
      'git checkout --detach FETCH_HEAD',
      'rm -rf .git',
    ].join(' && '),
    env: {
      SOURCE_CONTROL_REMOTE: checkout.remote,
      SOURCE_CONTROL_REVISION: checkout.sha,
      SOURCE_CONTROL_TOKEN: checkout.token,
    },
  };
}
