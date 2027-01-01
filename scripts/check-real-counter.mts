// Runs inside a Vercel preview build, where the store's settings exist.
// Fails the build (visible on GitHub) unless the real counter holds.
import { claimDailyStory } from '../lib/server/daily-limit.ts';
if (!process.env.KV_REST_API_URL && !process.env.UPSTASH_REDIS_REST_URL) throw new Error('store not connected to this environment');
// A random far-off day, so no real count is touched and reruns start fresh.
const now = new Date(Date.UTC(2100, 0, 1 + Math.floor(Math.random() * 300000), 17));
const env = { ...process.env, STORY_DAILY_LIMIT: undefined, STORY_DAILY_LIMIT_PER_CLIENT: undefined };
const status = async (c: string) => { const r = await claimDailyStory(c, { env, now }); return r.ok ? 200 : r.rejection.status; };
const same = [await status('v0'), await status('v0')];
const rest: number[] = [];
for (let i = 1; i <= 10; i++) rest.push(await status(`v${i}`));
console.log({ same, rest });
const want = JSON.stringify([[200, 429], [...Array(9).fill(200), 429]]);
if (JSON.stringify([same, rest]) !== want) throw new Error('the real counter did not hold');
console.log('REAL COUNTER OK');

// Control: this line is reached only after the counter held. Failing here proves the check really runs.
process.exit(1);
