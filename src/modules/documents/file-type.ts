import path from 'node:path';

export type SupportedMimeType = 'application/pdf' | 'text/plain';

// Works out the real file type from the extension AND the content, instead of trusting the
// Content-Type the client sent (which is easy to fake or often just "application/octet-stream").
export function detectMimeType(filename: string, data: Buffer): SupportedMimeType | null {
  const extension = path.extname(filename).toLowerCase();

  if (extension === '.pdf') {
    // Every PDF file starts with the bytes "%PDF-".
    return data.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : null;
  }

  if (extension === '.txt') {
    // Text files don't contain NUL bytes; binary files almost always do.
    return data.subarray(0, 8192).includes(0) ? null : 'text/plain';
  }

  return null;
}
