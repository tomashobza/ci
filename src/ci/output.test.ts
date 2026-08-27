import { describe, expect, it } from 'vitest';
import {
  identifyOutputs,
  isWorkspaceOutputPath,
  normalizeOutputPath,
} from './output';

describe('identifyOutputs', () => {
  it('keeps keyed identities stable across regenerated backup IDs', async () => {
    const first = await identifyOutputs(
      [{ id: 'backup-1', path: '/workspace/dist' }],
      'producer-key'
    );
    const second = await identifyOutputs(
      [{ id: 'backup-2', path: '/workspace/dist' }],
      'producer-key'
    );

    expect(first[0]!.identity).toBe(second[0]!.identity);
  });

  it('changes identities for different keys, paths, and output positions', async () => {
    const baseline = await identifyOutputs(
      [{ id: 'backup', path: '/workspace/dist' }],
      'producer-key'
    );
    const differentKey = await identifyOutputs(
      [{ id: 'backup', path: '/workspace/dist' }],
      'other-key'
    );
    const reordered = await identifyOutputs(
      [
        { id: 'types', path: '/workspace/types' },
        { id: 'backup', path: '/workspace/dist' },
      ],
      'producer-key'
    );

    expect(differentKey[0]!.identity).not.toBe(baseline[0]!.identity);
    expect(reordered[0]!.identity).not.toBe(baseline[0]!.identity);
    expect(reordered[1]!.identity).not.toBe(baseline[0]!.identity);
  });

  it('uses backup identity for outputs from an unkeyed producer', async () => {
    const first = await identifyOutputs(
      [{ id: 'backup-1', path: '/workspace/dist' }],
      undefined
    );
    const second = await identifyOutputs(
      [{ id: 'backup-2', path: '/workspace/dist' }],
      undefined
    );

    expect(first[0]!.identity).not.toBe(second[0]!.identity);
  });
});

describe('normalizeOutputPath', () => {
  it.each([
    ['.', '/workspace'],
    ['./', '/workspace'],
    ['node_modules', '/workspace/node_modules'],
    ['./packages/app/', '/workspace/packages/app'],
    ['packages/../node_modules', '/workspace/node_modules'],
  ])('normalizes %s inside the workspace', (path, expected) => {
    expect(normalizeOutputPath(path)).toBe(expected);
  });

  it.each(['', '/workspace', '../tmp', 'packages/../../tmp', 'bad\0path'])(
    'rejects unsafe output path %j',
    (path) => {
      expect(() => normalizeOutputPath(path)).toThrow(/output path/);
    }
  );
});

describe('isWorkspaceOutputPath', () => {
  it.each(['/workspace', '/workspace/node_modules', '/workspace/a b'])(
    'accepts canonical workspace path %s',
    (path) => {
      expect(isWorkspaceOutputPath(path)).toBe(true);
    }
  );

  it.each([
    '',
    'workspace',
    '/workspace-other',
    '/workspace/../tmp',
    '/workspace//nested',
    '/workspace/nested/',
    '/workspace\0escape',
  ])('rejects unsafe persisted path %j', (path) => {
    expect(isWorkspaceOutputPath(path)).toBe(false);
  });
});
