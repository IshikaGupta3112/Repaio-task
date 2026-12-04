import { describe, expect, it } from 'vitest';
import { detectMimeType } from '../../src/modules/documents/file-type.js';

describe('detectMimeType', () => {
  it('accepts a real PDF', () => {
    expect(detectMimeType('guide.PDF', Buffer.from('%PDF-1.7 ...'))).toBe('application/pdf');
  });

  it('rejects a file named .pdf that is not a PDF', () => {
    expect(detectMimeType('fake.pdf', Buffer.from('hello'))).toBeNull();
  });

  it('accepts plain text', () => {
    expect(detectMimeType('faq.txt', Buffer.from('Refunds take 5 days.'))).toBe('text/plain');
  });

  it('rejects binary content named .txt', () => {
    expect(detectMimeType('image.txt', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBeNull();
  });

  it('rejects other extensions', () => {
    expect(detectMimeType('report.docx', Buffer.from('PK...'))).toBeNull();
  });
});
