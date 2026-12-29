import { getRedis } from '@/server/session/redis';

const READ = `
local function read(key)
  local reply = redis.call('TYPE', key)
  local kind = type(reply) == 'table' and reply['ok'] or reply
  if kind == 'none' then return kind, '' end
  if kind == 'string' then return kind, redis.call('GET', key) end
  if string.find(string.lower(kind), 'rejson', 1, true) then
    return kind, redis.call('JSON.GET', key, '.')
  end
  error('unsupported JSON key type: ' .. kind)
end
`;
const SNAPSHOT = `${READ}
local kind, raw = read(KEYS[1])
return {kind, raw}
`;
// Check every snapshot before writing anything. Only keys with a matching
// group of four arguments are updated. The rest are explicit deletions.
const REPLACE = `${READ}
local writes = #ARGV / 4
for i = 1, writes do
  local kind, raw = read(KEYS[i])
  local offset = (i - 1) * 4
  if kind ~= ARGV[offset + 1] or raw ~= ARGV[offset + 2] then return 0 end
end
for i = 1, writes do
  local offset = (i - 1) * 4
  local kind, value, ttl = ARGV[offset + 1], ARGV[offset + 3], ARGV[offset + 4]
  if string.find(string.lower(kind), 'rejson', 1, true) then
    redis.call('JSON.SET', KEYS[i], '$', value)
  else
    redis.call('SET', KEYS[i], value, 'KEEPTTL')
  end
  if tonumber(ttl) > 0 then redis.call('EXPIRE', KEYS[i], ttl) end
end
for i = writes + 1, #KEYS do redis.call('DEL', KEYS[i]) end
return 1
`;

export interface RelatedJsonUpdate {
  key: string;
  update: (current: unknown) => unknown;
  ttlSeconds: number;
}

type Snapshot = [kind: string, raw: string];

function decode([kind, raw]: Snapshot) {
  return kind === 'none' ? null : JSON.parse(raw);
}

/** Retry the operation against a fresh exact snapshot, never a stale list.
 * Keep JSON opaque in Lua to preserve arrays and exact JS integers. Compatible
 * with Python WATCH/MULTI and existing RedisJSON/plain-string records.
 */
export async function updateJsonAtomically<T>(
  key: string,
  update: (current: T | null) => T | null | Promise<T | null>,
  ttlSeconds = 0,
  options?: {
    /** Commit a related document in the same operation, e.g. image history
     * alongside the terminal job. A null primary update skips both writes. */
    related?: RelatedJsonUpdate;
    /** Recompute inside update on every retry. Deletions commit with the
     * snapshot, so callers can preserve references added concurrently. */
    keysToDelete?: () => string[];
  },
): Promise<T | null> {
  const redis = getRedis();
  const related = options?.related;
  if (related?.key === key) throw new Error('Duplicate JSON update key');
  const writes = related ? [key, related.key] : [key];
  const deadline = performance.now() + 5000;
  do {
    const [primary, secondary] = await Promise.all(
      writes.map((id) => redis.eval(SNAPSHOT, 1, id) as Promise<Snapshot>),
    );
    const next = await update(decode(primary) as T | null);
    if (next === null) return null;
    const args = [...primary, JSON.stringify(next), ttlSeconds];
    if (related) {
      args.push(
        ...secondary,
        JSON.stringify(related.update(decode(secondary))),
        related.ttlSeconds,
      );
    }
    const deletions = [...new Set(options?.keysToDelete?.() || [])];
    if (deletions.some((id) => writes.includes(id))) {
      throw new Error('Cannot delete the JSON key being updated');
    }
    if (
      (await redis.eval(
        REPLACE,
        writes.length + deletions.length,
        ...writes,
        ...deletions,
        ...args,
      )) === 1
    )
      return next;
    await new Promise((resolve) =>
      setTimeout(resolve, 5 + Math.floor(Math.random() * 20)),
    );
  } while (performance.now() < deadline);
  throw new Error('Concurrent update could not be committed. Please retry.');
}
