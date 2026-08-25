import { describe, expect, it } from 'vitest';
import { composeCacheKey } from './cache-key';
import type { OutputHandle } from './output';

describe('composeCacheKey', () => {
  it('is stable across different backup IDs with the same identity', async () => {
    const first = await composeCacheKey('build', [
      output('backup-1', 'source-identity'),
      'configuration-v1',
    ]);
    const second = await composeCacheKey('build', [
      output('backup-2', 'source-identity'),
      'configuration-v1',
    ]);

    expect(first).toBe(second);
  });

  it.each([
    ['name', 'other-build', [output('backup', 'source'), 'config']],
    ['part order', 'build', ['config', output('backup', 'source')]],
    ['string key', 'build', [output('backup', 'source'), 'other-config']],
    ['output identity', 'build', [output('backup', 'other-source'), 'config']],
  ])('changes when %s changes', async (_field, name, parts) => {
    expect(await composeCacheKey(name, parts)).not.toBe(
      await composeCacheKey('build', [output('backup', 'source'), 'config'])
    );
  });

  it('rejects empty names, strings, and output identities', async () => {
    await expect(composeCacheKey('', ['key'])).rejects.toThrow(
      'cache key name must not be empty'
    );
    await expect(composeCacheKey('build', [''])).rejects.toThrow(
      'string part must not be empty'
    );
    await expect(
      composeCacheKey('build', [output('backup', '')])
    ).rejects.toThrow('output identity is missing');
  });
});

function output(id: string, identity: string): OutputHandle {
  return { id, path: '/workspace', identity };
}
