import { describe, expect, it } from 'vitest';
import { plainDescription } from '../../src/routes/integrations';

/**
 * The Worker's server-side Jira connector must flatten Cloud's ADF
 * descriptions with the same rules as the browser client (shared/jiraAdf.ts,
 * unit-tested in src/test/jiraClient.test.ts): previously every non-string
 * description came back as '' — the whole Jira Cloud text was silently lost.
 */
describe('shared-mode Jira descriptions (ADF flattening)', () => {
  const adf = (blocks: unknown[]): unknown => ({ type: 'doc', version: 1, content: blocks });

  it('flattens paragraphs, hard breaks and lists to line-based text', () => {
    const doc = adf([
      { type: 'paragraph', content: [{ type: 'text', text: 'First line' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Second line' }, { type: 'hardBreak' }, { type: 'text', text: 'after a break' }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '- item text' }] }] }] },
    ]);
    expect(plainDescription(doc)).toBe('First line\nSecond line\nafter a break\n- item text');
  });

  it('Data Center plain strings pass through trimmed', () => {
    expect(plainDescription('  plain DC text  ')).toBe('plain DC text');
  });

  it('null/undefined/malformed descriptions become an empty string (never a crash)', () => {
    expect(plainDescription(null)).toBe('');
    expect(plainDescription(undefined)).toBe('');
    expect(plainDescription(42)).toBe('');
    expect(plainDescription({ type: 'doc' })).toBe('');
  });

  it('caps the result at 20,000 characters', () => {
    expect(plainDescription('x'.repeat(25_000)).length).toBe(20_000);
  });
});
