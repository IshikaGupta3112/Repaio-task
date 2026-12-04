import { describe, expect, it } from 'vitest';
import { chunkPages, estimateTokens, normalizeText } from '../../src/ingestion/chunk-text.js';

const sentence = (n: number) => `This is sentence number ${n} about refunds and shipping.`;

describe('normalizeText', () => {
  it('collapses whitespace, unifies line endings and removes NUL characters', () => {
    expect(normalizeText('  Hello\u0000   world \r\n\r\n\r\n\r\nNext\tline  ')).toBe('Hello world\n\nNext line');
  });
});

describe('chunkPages', () => {
  it('returns no chunks for empty or whitespace-only text', () => {
    expect(chunkPages([{ pageNumber: 1, text: '   \n\n  ' }])).toEqual([]);
  });

  it('keeps short text in a single chunk', () => {
    const chunks = chunkPages([{ pageNumber: null, text: 'Refunds take 5 days.' }]);
    expect(chunks).toEqual([{ index: 0, content: 'Refunds take 5 days.', pageNumber: null, tokenCount: 5 }]);
  });

  it('never exceeds the max size and numbers chunks in order', () => {
    const text = Array.from({ length: 200 }, (_, i) => sentence(i)).join(' ');
    const chunks = chunkPages([{ pageNumber: 1, text }], { maxTokens: 50, overlapTokens: 10 });

    expect(chunks.length).toBeGreaterThan(5);
    chunks.forEach((chunk, i) => {
      expect(chunk.index).toBe(i);
      expect(chunk.content.length).toBeLessThanOrEqual(50 * 4);
      expect(chunk.tokenCount).toBe(estimateTokens(chunk.content));
    });
  });

  it('repeats the end of one chunk at the start of the next (overlap)', () => {
    const text = Array.from({ length: 40 }, (_, i) => sentence(i)).join(' ');
    const chunks = chunkPages([{ pageNumber: 1, text }], { maxTokens: 50, overlapTokens: 20 });

    const lastSentenceOfFirst = chunks[0]!.content.split(/(?<=\.)\s/).at(-1)!;
    expect(chunks[1]!.content.startsWith(lastSentenceOfFirst)).toBe(true);
  });

  it('prefers paragraph boundaries', () => {
    const paragraph = (n: number) => `Paragraph ${n}. ` + 'Some words here. '.repeat(5).trim();
    const text = [paragraph(1), paragraph(2), paragraph(3)].join('\n\n');
    const chunks = chunkPages([{ pageNumber: 1, text }], { maxTokens: 60, overlapTokens: 0 });

    for (const chunk of chunks) expect(chunk.content.startsWith('Paragraph')).toBe(true);
  });

  it('splits a huge word-only string without losing text', () => {
    const text = 'x'.repeat(1000);
    const chunks = chunkPages([{ pageNumber: 1, text }], { maxTokens: 50, overlapTokens: 0 });
    expect(chunks.map((c) => c.content).join('')).toBe(text);
  });

  it('keeps chunks on their own page and indexes across pages', () => {
    const chunks = chunkPages([
      { pageNumber: 1, text: 'Page one text.' },
      { pageNumber: 2, text: 'Page two text.' },
    ]);
    expect(chunks.map((c) => [c.index, c.pageNumber])).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });
});
