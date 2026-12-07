import type { SearchResult } from '../retrieval/search.js';

export interface Citation {
  sourceId: number; // the [n] marker used in the answer
  documentId: string;
  filename: string;
  pageNumber: number | null;
  chunkId: string;
  snippet: string;
}

const SNIPPET_LENGTH = 200;

// Numbers every chunk the agent retrieved during one turn: [1], [2], ... The model cites these
// numbers in its answer, and we turn them back into real document references. The same chunk
// found by two searches keeps its first number.
export class SourceRegistry {
  private readonly byChunkId = new Map<string, Citation>();

  add(result: SearchResult): number {
    const existing = this.byChunkId.get(result.chunkId);
    if (existing) return existing.sourceId;

    const citation: Citation = {
      sourceId: this.byChunkId.size + 1,
      documentId: result.documentId,
      filename: result.filename,
      pageNumber: result.pageNumber,
      chunkId: result.chunkId,
      snippet: result.content.length > SNIPPET_LENGTH ? result.content.slice(0, SNIPPET_LENGTH) + '…' : result.content,
    };
    this.byChunkId.set(result.chunkId, citation);
    return citation.sourceId;
  }

  get(sourceId: number): Citation | undefined {
    return [...this.byChunkId.values()].find((citation) => citation.sourceId === sourceId);
  }

  get size(): number {
    return this.byChunkId.size;
  }
}

// Finds markers like [1] or [1, 3] in the answer and returns the matching citations.
// Markers for sources that were never retrieved (the model made them up) are removed from the
// text, so every reference the customer sees points to a real chunk we actually retrieved.
// Bracketed filenames like "[returns.txt]" are removed too: sources are cited by number, and
// the citation list below the answer already shows the file.
export function resolveCitations(answer: string, sources: SourceRegistry): { answer: string; citations: Citation[] } {
  const cited = new Map<number, Citation>();

  const cleaned = answer.replace(/\s?\[[^\[\]\n]+\.(?:txt|pdf)\]/gi, '').replace(/\s?\[(\d+(?:\s*,\s*\d+)*)\]/g, (marker: string, list: string) => {
    const valid = list
      .split(',')
      .map((n) => Number(n.trim()))
      .filter((n) => sources.get(n) !== undefined);
    if (valid.length === 0) return '';
    for (const n of valid) cited.set(n, sources.get(n)!);
    const leadingSpace = marker.startsWith(' ') ? ' ' : '';
    return `${leadingSpace}[${valid.join(', ')}]`;
  });

  return { answer: cleaned, citations: [...cited.values()].sort((a, b) => a.sourceId - b.sourceId) };
}
