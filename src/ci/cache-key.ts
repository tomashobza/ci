// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { sha256Hex } from '../shared/sha256';
import type { CacheKeyValue } from '../pipeline';

/** Hashes explicit strings and output identities into one caller key. */
export function hashCacheKeyParts(
  domain: string,
  parts: CacheKeyValue[]
): Promise<string> {
  const normalized = parts
    .map((part) =>
      typeof part === 'string'
        ? { type: 'string' as const, value: part }
        : { type: 'output' as const, identity: part.identity }
    )
    .sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right))
    );
  return sha256Hex(
    JSON.stringify({
      version: 1,
      domain,
      parts: normalized,
    })
  );
}
