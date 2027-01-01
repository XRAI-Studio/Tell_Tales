import { createHmac } from 'node:crypto';
import type { GuardRejection } from './guards';

/**
 * One shared count of stories per day, across every server instance.
 *
 * The guards in guards.ts live in each instance's memory, so their limits
 * multiply by however many instances Vercel happens to run. This one is kept
 * in a Redis store that all of them talk to, which makes it a real ceiling:
 * past it, no story is paid for until the next day.
 *
 * It talks to Upstash's REST API with plain fetch rather than an SDK. Two
 * settings switch it on, and Vercel adds them when the store is connected:
 * KV_REST_API_URL and KV_REST_API_TOKEN (or the UPSTASH_REDIS_REST_* names).
 *
 * Without a store it does nothing, and only the per-instance guards apply.
 * With a store that cannot be reached, it refuses: the limit exists to cap
 * spending, so "unknown" has to mean "no".
 */

const DEFAULT_PER_DAY = 10;
const DEFAULT_PER_CLIENT = 1;
const STORE_TIMEOUT_MS = 3_000;

/** Longer than a day so a count never expires while it is still in use. */
const KEY_TTL_SECONDS = 48 * 60 * 60;

/** The day rolls over at midnight here, whatever clock the server keeps. */
const TIME_ZONE = 'America/New_York';

/**
 * Checks both counts and adds to them in one step. Done as separate commands,
 * two requests arriving together could both see room for one last story.
 */
export const CLAIM_SCRIPT = `
local day = tonumber(redis.call('GET', KEYS[1]) or '0')
local client = tonumber(redis.call('GET', KEYS[2]) or '0')
if day >= tonumber(ARGV[1]) then return 'day' end
if client >= tonumber(ARGV[2]) then return 'client' end
redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
return 'ok'
`.trim();

type Env = Record<string, string | undefined>;
type Store = { url: string; token: string };

export type DailyClaim = { ok: true } | { ok: false; rejection: GuardRejection };

function firstSet(env: Env, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** null when nothing is configured; throws when only half of it is. */
function storeFromEnv(env: Env): Store | null {
  const url = firstSet(env, 'KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL');
  const token = firstSet(env, 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN');
  if (!url && !token) return null;
  if (!url || !token) throw new Error('The daily limit store needs both its URL and its token');
  return { url, token };
}

/** Whole numbers only. 0 is allowed and closes the storyteller for the day. */
function limitFromEnv(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : fallback;
}

export function dayStamp(now: Date): string {
  // en-CA formats a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(now);
}

/**
 * The store sees a keyed hash of the visitor, never the address itself. The
 * day is part of the input, so one visitor cannot be followed across days.
 */
function hashClient(client: string, day: string, secret: string): string {
  return createHmac('sha256', secret).update(`${day}:${client}`).digest('hex').slice(0, 32);
}

/**
 * Count one story against today's shared limits. Call it once per generation,
 * after the request is known to be valid and before any model is called.
 */
export async function claimDailyStory(
  client: string,
  { env = process.env as Env, now = new Date() }: { env?: Env; now?: Date } = {},
): Promise<DailyClaim> {
  let verdict: unknown;
  try {
    const store = storeFromEnv(env);
    if (!store) return { ok: true };

    const day = dayStamp(now);
    // Preview deployments share the store but must not use up the real count.
    const prefix = `tell-tales:${env.VERCEL_ENV ?? 'local'}:${day}`;
    const response = await fetch(store.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${store.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([
        'EVAL',
        CLAIM_SCRIPT,
        '2',
        `${prefix}:all`,
        `${prefix}:client:${hashClient(client, day, store.token)}`,
        String(limitFromEnv(env, 'STORY_DAILY_LIMIT', DEFAULT_PER_DAY)),
        String(limitFromEnv(env, 'STORY_DAILY_LIMIT_PER_CLIENT', DEFAULT_PER_CLIENT)),
        String(KEY_TTL_SECONDS),
      ]),
      cache: 'no-store',
      signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The daily limit store answered ${response.status}`);
    verdict = ((await response.json()) as { result?: unknown }).result;
  } catch (error) {
    console.error('Daily limit check failed, refusing the story:', error);
    verdict = undefined;
  }

  if (verdict === 'ok') return { ok: true };
  if (verdict === 'day') {
    return refuse(429, 'The storyteller has told all of its stories for today. Come back tomorrow.', 3600);
  }
  if (verdict === 'client') {
    return refuse(429, 'You have reached your limit for today. Come back tomorrow for another story.', 3600);
  }
  return refuse(503, 'The storyteller cannot start a story right now. Try again in a few minutes.', 60);
}

function refuse(status: number, message: string, retryAfterSeconds: number): DailyClaim {
  return { ok: false, rejection: { status, message, retryAfterSeconds } };
}
