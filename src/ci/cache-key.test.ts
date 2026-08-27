import { describe, expect, it } from 'vitest';
import { hashCacheKeyParts } from './cache-key';

describe('hashCacheKeyParts', () => {
  it('uses output identities instead of backup IDs', async () => {
    const first = await hashCacheKeyParts('build', [
      { id: 'backup-1', path: '/workspace', identity: 'source-identity' },
      'production',
    ]);
    const second = await hashCacheKeyParts('build', [
      { id: 'backup-2', path: '/workspace', identity: 'source-identity' },
      'production',
    ]);

    expect(first).toBe(second);
  });

  it('ignores part order but changes with domain and output identities', async () => {
    const baseline = await hashCacheKeyParts('build', [
      { id: 'backup', path: '/workspace', identity: 'source' },
      'production',
    ]);

    await expect(
      hashCacheKeyParts('deploy', [
        { id: 'backup', path: '/workspace', identity: 'source' },
        'production',
      ])
    ).resolves.not.toBe(baseline);
    await expect(
      hashCacheKeyParts('build', [
        'production',
        { id: 'backup', path: '/workspace', identity: 'source' },
      ])
    ).resolves.toBe(baseline);
    await expect(
      hashCacheKeyParts('build', [
        { id: 'backup', path: '/workspace', identity: 'other-source' },
        'production',
      ])
    ).resolves.not.toBe(baseline);
  });
});
