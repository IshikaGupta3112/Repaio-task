import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const KEY_PREFIX = 'sk_org_';

// A new random API key, e.g. "sk_org_3x9F...". Shown to the user once, never stored.
export function generateApiKey(): string {
  return KEY_PREFIX + randomBytes(32).toString('base64url');
}

// What we store and look up. SHA-256 is fine here (unlike passwords) because keys are long and random.
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

// First characters of a key, safe to display so users can tell their keys apart.
export function apiKeyPrefix(key: string): string {
  return key.slice(0, KEY_PREFIX.length + 6);
}

// Compares two secrets in constant time, so response timing can't leak how much matched.
export function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
