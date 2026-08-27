import { describe, expect, it } from 'vitest';
import { prepareCheckoutRunner } from './checkout';

describe('prepareCheckoutRunner', () => {
  it('prepares an authenticated Git checkout without embedding credentials', () => {
    const prepared = prepareCheckoutRunner({
      kind: 'git',
      remote: 'https://example.com/repo.git',
      token: 'secret-token',
      sha: 'abc123',
    });

    expect(prepared.command).toContain('git init -q .');
    expect(prepared.command).toContain('$SOURCE_CONTROL_TOKEN');
    expect(prepared.command).not.toContain('secret-token');
    expect(prepared.env).toEqual({
      SOURCE_CONTROL_REMOTE: 'https://example.com/repo.git',
      SOURCE_CONTROL_REVISION: 'abc123',
      SOURCE_CONTROL_TOKEN: 'secret-token',
    });
  });

  it('prepares an archive checkout using an environment URL', () => {
    const prepared = prepareCheckoutRunner({
      kind: 'archive',
      url: 'https://example.com/source.tar.gz?token=secret',
    });

    expect(prepared.command).toContain('$SOURCE_ARCHIVE_URL');
    expect(prepared.command).not.toContain('token=secret');
    expect(prepared.env).toEqual({
      SOURCE_ARCHIVE_URL: 'https://example.com/source.tar.gz?token=secret',
    });
  });
});
