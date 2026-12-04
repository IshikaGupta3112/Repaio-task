import { extractText as extractPdfText, getDocumentProxy } from 'unpdf';
import type { SupportedMimeType } from '../modules/documents/file-type.js';

export interface PageText {
  pageNumber: number | null; // null for TXT files, which have no pages
  text: string;
}

// Pulls plain text out of a file, page by page for PDFs so chunks can cite their page.
export async function extractText(data: Buffer, mimeType: SupportedMimeType): Promise<PageText[]> {
  if (mimeType === 'text/plain') {
    return [{ pageNumber: null, text: data.toString('utf8') }];
  }

  // Copy into a fresh Uint8Array: pdf.js may take ownership of (detach) the buffer it's given.
  const pdf = await getDocumentProxy(new Uint8Array(data));
  try {
    const { text } = await extractPdfText(pdf, { mergePages: false });
    return text.map((pageText, i) => ({ pageNumber: i + 1, text: pageText }));
  } finally {
    await pdf.cleanup(); // free memory held by parsed pages and fonts
  }
}
