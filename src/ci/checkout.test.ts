import { describe, expect, it, vi } from 'vitest';
import { CHECKOUT_COMMAND, prepareCheckoutRunner } from './checkout';

describe('prepareCheckoutRunner', () => {
  it('prepares and revokes authenticated checkout credentials', async () => {
    const revokeToken = vi.fn().mockResolvedValue(true);
    const prepared = await prepareCheckoutRunner(
      {
        info: vi.fn().mockResolvedValue({
          remote: 'https://example.com/repo.git',
        }),
        readCommit: vi.fn(),
        readTree: vi.fn(),
        createToken: vi.fn().mockResolvedValue({
          id: 'token-id',
          plaintext: 'secret-token',
        }),
        revokeToken,
      },
      'abc123'
    );

    expect(CHECKOUT_COMMAND).toContain('$SOURCE_CONTROL_TOKEN');
    expect(CHECKOUT_COMMAND).not.toContain('secret-token');
    expect(prepared.env).toEqual({
      SOURCE_CONTROL_REMOTE: 'https://example.com/repo.git',
      SOURCE_CONTROL_REVISION: 'abc123',
      SOURCE_CONTROL_TOKEN: 'secret-token',
    });
    await prepared.revokeCredentials();
    expect(revokeToken).toHaveBeenCalledWith('token-id');
  });

  it('prepares a public checkout without credentials', async () => {
    const prepared = await prepareCheckoutRunner(
      {
        info: vi.fn().mockResolvedValue({
          remote: 'https://github.com/cloudflare/example.git',
        }),
        readCommit: vi.fn(),
        readTree: vi.fn(),
      },
      'abc123'
    );

    expect(prepared.env).toEqual({
      SOURCE_CONTROL_REMOTE: 'https://github.com/cloudflare/example.git',
      SOURCE_CONTROL_REVISION: 'abc123',
    });
    await expect(prepared.revokeCredentials()).resolves.toBeUndefined();
  });
});
