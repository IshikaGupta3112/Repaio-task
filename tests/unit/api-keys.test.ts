import { describe, expect, it } from 'vitest';
import { apiKeyPrefix, generateApiKey, hashApiKey, secretsEqual } from '../../src/lib/api-keys.js';

describe('api keys', () => {
  it('generates unique, prefixed keys', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a).toMatch(/^sk_org_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it('hashes deterministically and never returns the key itself', () => {
    const key = generateApiKey();
    expect(hashApiKey(key)).toBe(hashApiKey(key));
    expect(hashApiKey(key)).not.toContain(key);
    expect(hashApiKey(key)).toHaveLength(64);
  });

  it('shows only a short prefix', () => {
    const key = generateApiKey();
    expect(apiKeyPrefix(key)).toBe(key.slice(0, 13));
  });

  it('compares secrets correctly', () => {
    expect(secretsEqual('abc', 'abc')).toBe(true);
    expect(secretsEqual('abc', 'abd')).toBe(false);
    expect(secretsEqual('abc', 'abcd')).toBe(false);
  });
});
