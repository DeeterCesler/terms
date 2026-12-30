import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

const { getRankings } = vi.hoisted(() => {
  // Set before config.ts loads, so the real .env is never used here.
  process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none';
  process.env.ADMIN_SECRET = 'test-secret';
  process.env.RATE_LIMIT_MAX = '4';
  return { getRankings: vi.fn() };
});

vi.mock('./db/client.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('./db/queries/analyses.js', async (original) => ({
  ...(await original<typeof import('./db/queries/analyses.js')>()),
  getRankings,
  getCoverageStats: vi.fn(async () => ({
    sites_covered: 1, sites_queued: 0, last_analyzed_at: null, last_added_domain: null,
  })),
}));
const linked = vi.hoisted(() => ({ siblings: ['claude.ai'] }));
vi.mock('./db/queries/sites.js', () => ({
  getSiteByDomain: vi.fn(),
  countSites: vi.fn(),
  getSiblingDomains: vi.fn(async () => linked.siblings),
  deleteSite: vi.fn(async () => {
    linked.siblings = [];
    return true;
  }),
}));

const { createApp } = await import('./app.js');
const { getCachedCheck, setCachedCheck } = await import('./cache/checkCache.js');

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

// Each test is its own visitor, so one test's requests don't use up another's limit.
const as = (ip: string, init: RequestInit = {}) => ({
  ...init,
  headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': ip },
});

describe('app', () => {
  it('shows a summary with dollar signs in it exactly as written', async () => {
    const summary = "Costs $& or $' or $$5";
    getRankings.mockResolvedValue({
      best: [{ domain: 'a.com', overall_score: 9, summary, shared_domains: [] }],
      worst: [],
    });
    const html = await (await fetch(`${base}/`, as('203.0.113.1'))).text();
    expect(html).toContain('Costs $&amp; or $&#39; or $$5');
    expect(html).not.toContain('<!--');
  });

  it.each(['/', '/rankings'])('limits how often one visitor can load %s', async (path) => {
    getRankings.mockResolvedValue({ best: [], worst: [] });
    const visitor = `198.51.100.${path.length}`;
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) seen.push((await fetch(base + path, as(visitor))).status);
    expect(seen[3]).not.toBe(429);
    expect(seen[4]).toBe(429);
  });

  it('calls a request it cannot read a bad request, not a server fault', async () => {
    const broken = await fetch(`${base}/api/v1/request/a.com`, as('203.0.113.2', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops',
    }));
    expect(broken.status).toBe(400);
    expect((await fetch(`${base}/api/v1/check/%E0%A4%A`, as('203.0.113.2'))).status).toBe(400);
  });

  it('forgets saved results for a deleted site and the sites that shared its policy', async () => {
    const result = { found: true } as Parameters<typeof setCachedCheck>[1];
    setCachedCheck('anthropic.com', result);
    setCachedCheck('claude.ai', result);
    const res = await fetch(`${base}/admin/sites/anthropic.com`, as('203.0.113.3', {
      method: 'DELETE', headers: { 'x-admin-secret': 'test-secret' },
    }));
    expect(res.status).toBe(200);
    expect(getCachedCheck('anthropic.com')).toBeUndefined();
    expect(getCachedCheck('claude.ai')).toBeUndefined();
  });
});
