import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

// A simple Redis lock: "only one request at a time may work on this conversation".
// SET ... NX only sets the key if it doesn't exist; PX makes it expire on its own, so a crashed
// process can't hold the lock forever.
export async function acquireLock(redis: Redis, key: string, ttlMs: number): Promise<string | null> {
  const token = randomUUID();
  const result = await redis.set(key, token, 'PX', ttlMs, 'NX');
  return result === 'OK' ? token : null;
}

// Deletes the lock only if we still own it (compares the token). Done in a Lua script so the
// check and the delete happen as one atomic step inside Redis.
const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0`;

export async function releaseLock(redis: Redis, key: string, token: string): Promise<void> {
  await redis.eval(RELEASE_SCRIPT, 1, key, token);
}
