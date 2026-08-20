import { describe, expect, it } from 'vitest';
import { isWorkspaceOutputPath, normalizeOutputPath } from './output';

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
