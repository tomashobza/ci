// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { sha256Hex } from '../shared/sha256';
import { slugify } from '../shared/slugify';

type RunSource = {
  provider: string;
  owner: string;
  repo: string;
  sha: string;
};

/** Builds a length-limited Workflow ID from source identity. */
export async function runId(source: RunSource) {
  const digest = await sha256Hex(
    JSON.stringify([
      source.provider,
      source.owner,
      source.repo,
      source.sha.toLowerCase(),
    ])
  );
  const provider = slugify(source.provider).slice(0, 12) || 'source';
  const repo = slugify(source.repo).slice(0, 16) || 'repo';
  return `ci-${provider}-${repo}-${digest}`;
}
