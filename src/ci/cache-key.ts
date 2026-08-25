// Copyright (c) 2026 Cloudflare, Inc.
// SPDX-License-Identifier: Apache-2.0

import { sha256Hex } from '../shared/sha256';
import type { OutputHandle } from './output';

export type ResolvedCacheKeyPart = string | OutputHandle;

/** Hashes ordered string keys and output identities into one caller key. */
export async function composeCacheKey(
  name: string,
  parts: ResolvedCacheKeyPart[]
): Promise<string> {
  if (!name || name.trim().length === 0) {
    throw new Error('cache key name must not be empty');
  }
  return sha256Hex(
    JSON.stringify({
      version: 1,
      name,
      parts: parts.map((part) => {
        if (typeof part === 'string') {
          if (part.length === 0) {
            throw new Error(
              `cache key(${name}): string part must not be empty`
            );
          }
          return { type: 'string' as const, value: part };
        }
        if (!part.identity) {
          throw new Error(`cache key(${name}): output identity is missing`);
        }
        return { type: 'output' as const, identity: part.identity };
      }),
    })
  );
}
