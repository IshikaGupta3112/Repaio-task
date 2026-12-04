import type { PageText } from './extract-text.js';

export interface TextChunk {
  index: number;
  content: string;
  pageNumber: number | null;
  tokenCount: number;
}

export interface ChunkOptions {
  maxTokens: number; // upper bound for one chunk
  overlapTokens: number; // text repeated from the end of the previous chunk, so context isn't cut mid-thought
}

// ~500 tokens is about 2-3 paragraphs: small enough to be specific, big enough to make sense alone.
export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxTokens: 500, overlapTokens: 60 };

// Rough rule of thumb for English with OpenAI tokenizers: 1 token ≈ 4 characters.
const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

// A piece of text plus the separator that originally came before it.
interface Unit {
  text: string;
  separator: string;
}

// Splits every page into chunks. Chunks never span two pages, so each has one page number.
export function chunkPages(pages: PageText[], options: ChunkOptions = DEFAULT_CHUNK_OPTIONS): TextChunk[] {
  const maxChars = options.maxTokens * CHARS_PER_TOKEN;
  const overlapChars = options.overlapTokens * CHARS_PER_TOKEN;
  const chunks: TextChunk[] = [];

  for (const page of pages) {
    for (const content of chunkText(normalizeText(page.text), maxChars, overlapChars)) {
      chunks.push({
        index: chunks.length,
        content,
        pageNumber: page.pageNumber,
        tokenCount: estimateTokens(content),
      });
    }
  }
  return chunks;
}

// Cleans up extracted text: unify line endings, collapse runs of spaces and blank lines,
// and remove NUL characters (PDFs sometimes contain them and Postgres text can't store them).
export function normalizeText(text: string): string {
  return text
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Greedy packing: add units to the current chunk until the next one wouldn't fit,
// then start a new chunk that begins with the last bit of the previous one (the overlap).
function chunkText(text: string, maxChars: number, overlapChars: number): string[] {
  const chunks: string[] = [];
  let current: Unit[] = [];

  for (const unit of splitIntoUnits(text, maxChars)) {
    if (current.length > 0 && joinUnits([...current, unit]).length > maxChars) {
      chunks.push(joinUnits(current));
      current = overlapTail(current, overlapChars);
      // If even the overlap plus this unit is too big, drop the overlap.
      if (current.length > 0 && joinUnits([...current, unit]).length > maxChars) current = [];
    }
    current.push(unit);
  }

  if (current.length > 0) chunks.push(joinUnits(current));
  return chunks;
}

// Breaks text into units no longer than maxChars, preferring natural boundaries:
// paragraphs first, then sentences, then words.
function splitIntoUnits(text: string, maxChars: number): Unit[] {
  const units: Unit[] = [];

  for (const paragraph of text.split(/\n\n+/)) {
    if (!paragraph.trim()) continue;

    if (paragraph.length <= maxChars) {
      units.push({ text: paragraph, separator: '\n\n' });
      continue;
    }

    const sentences = paragraph.split(/(?<=[.!?])\s+/);
    sentences.forEach((sentence, i) => {
      const separator = i === 0 ? '\n\n' : ' ';
      if (sentence.length <= maxChars) {
        units.push({ text: sentence, separator });
      } else {
        splitByWords(sentence, maxChars).forEach((piece, j) =>
          units.push({ text: piece, separator: j === 0 ? separator : ' ' }),
        );
      }
    });
  }
  return units;
}

// Last resort for a very long sentence: cut at spaces (or mid-word if a "word" is huge).
function splitByWords(text: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let current = '';

  for (const word of text.split(/\s+/)) {
    if (word.length > maxChars) {
      if (current) pieces.push(current);
      for (let i = 0; i < word.length; i += maxChars) pieces.push(word.slice(i, i + maxChars));
      current = '';
    } else if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ' ' + word;
    } else {
      pieces.push(current);
      current = word;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function joinUnits(units: Unit[]): string {
  return units.map((unit, i) => (i === 0 ? unit.text : unit.separator + unit.text)).join('');
}

// The trailing units of a chunk that fit within the overlap budget.
function overlapTail(units: Unit[], overlapChars: number): Unit[] {
  const tail: Unit[] = [];
  for (let i = units.length - 1; i >= 0; i--) {
    const candidate = [units[i]!, ...tail];
    if (joinUnits(candidate).length > overlapChars) break;
    tail.unshift(units[i]!);
  }
  return tail;
}
