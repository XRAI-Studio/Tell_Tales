import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_SCRIPT, claimDailyStory, dayStamp } from './daily-limit';

const STORE = { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 'secret' };
const NOON = new Date('2027-01-01T17:00:00Z');

function answer(body: unknown, status = 200) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function sentCommand(fetchMock: ReturnType<typeof answer>, call = 0): string[] {
  return JSON.parse(fetchMock.mock.calls[call][1].body as string);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('claimDailyStory', () => {
  it('does nothing until a store is connected', async () => {
    const fetchMock = answer({ result: 'ok' });
    await expect(claimDailyStory('ip:1', { env: {} })).resolves.toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks the store in one command, with the default limits', async () => {
    const fetchMock = answer({ result: 'ok' });
    await expect(claimDailyStory('ip:203.0.113.5', { env: STORE, now: NOON })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const command = sentCommand(fetchMock);
    expect(command.slice(0, 4)).toEqual(['EVAL', CLAIM_SCRIPT, '2', 'tell-tales:local:2027-01-01:all']);
    expect(command.slice(5)).toEqual(['10', '1', '172800']);
  });

  it('never sends the visitor address to the store', async () => {
    const fetchMock = answer({ result: 'ok' });
    await claimDailyStory('ip:203.0.113.5', { env: STORE, now: NOON });
    expect(fetchMock.mock.calls[0][1].body).not.toContain('203.0.113.5');
  });

  it('gives a visitor the same key all day and a new one the next day', async () => {
    const fetchMock = answer({ result: 'ok' });
    const next = new Date('2027-01-02T17:00:00Z');
    await claimDailyStory('ip:1', { env: STORE, now: NOON });
    await claimDailyStory('ip:1', { env: STORE, now: NOON });
    await claimDailyStory('ip:1', { env: STORE, now: next });
    const ids = [0, 1, 2].map((i) => sentCommand(fetchMock, i)[4].split(':client:')[1]);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('reads the limits from the environment, and lets 0 close it', async () => {
    const fetchMock = answer({ result: 'day' });
    const env = { ...STORE, STORY_DAILY_LIMIT: '0', STORY_DAILY_LIMIT_PER_CLIENT: 'lots' };
    await claimDailyStory('ip:1', { env, now: NOON });
    expect(sentCommand(fetchMock).slice(5, 7)).toEqual(['0', '1']);
  });

  it('keeps preview deployments out of the real count', async () => {
    const fetchMock = answer({ result: 'ok' });
    await claimDailyStory('ip:1', { env: { ...STORE, VERCEL_ENV: 'preview' }, now: NOON });
    expect(sentCommand(fetchMock)[3]).toBe('tell-tales:preview:2027-01-01:all');
  });

  it.each([
    ['day', /all of its stories/],
    ['client', /your limit for today/],
  ])('refuses with a clear message when the %s limit is reached', async (result, message) => {
    answer({ result });
    const claim = await claimDailyStory('ip:1', { env: STORE, now: NOON });
    expect(claim.ok).toBe(false);
    if (!claim.ok) {
      expect(claim.rejection.status).toBe(429);
      expect(claim.rejection.message).toMatch(message);
    }
  });

  it.each([
    ['an error status', () => answer({ error: 'nope' }, 401)],
    ['an answer it does not know', () => answer({ result: null })],
    ['a network failure', () => vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')))],
  ])('refuses rather than spend when the store gives %s', async (_name, arrange) => {
    arrange();
    const claim = await claimDailyStory('ip:1', { env: STORE, now: NOON });
    expect(claim.ok).toBe(false);
    if (!claim.ok) expect(claim.rejection.status).toBe(503);
  });

  it('refuses when only half of the store settings are there', async () => {
    const claim = await claimDailyStory('ip:1', { env: { KV_REST_API_URL: 'https://store.example' } });
    expect(claim.ok).toBe(false);
  });
});

describe('dayStamp', () => {
  it('rolls over at midnight in New York, not in UTC', () => {
    expect(dayStamp(new Date('2027-01-02T04:59:00Z'))).toBe('2027-01-01');
    expect(dayStamp(new Date('2027-01-02T05:00:00Z'))).toBe('2027-01-02');
  });
});
