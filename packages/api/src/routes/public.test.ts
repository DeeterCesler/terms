import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';

const getSiteByDomain = vi.fn();
const getLatestAnalysis = vi.fn();
const getUpcomingAnalysis = vi.fn();
const getTermsDocs = vi.fn();
const addCandidate = vi.fn();

vi.mock('../db/queries/sites.js', () => ({ getSiteByDomain }));
vi.mock('../db/queries/analyses.js', () => ({
  getLatestAnalysis,
  getUpcomingAnalysis,
  getTermsDocs,
  termsLabel: (p: string | null) => p ?? 'Terms of Service',
  getAnalysisHistory: vi.fn(),
  getRankings: vi.fn(),
}));
vi.mock('../db/queries/policy_sources.js', () => ({ getSitesForSource: vi.fn(async () => []) }));
vi.mock('../db/queries/candidates.js', () => ({
  addCandidate,
  getCandidateByDomain: vi.fn(async () => null),
}));
// The real limiter pulls in config, which requires DATABASE_URL and ADMIN_SECRET.
vi.mock('../middleware/rateLimiter.js', () => ({
  requestRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { publicRouter } = await import('./public.js');

function analysisRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'a1',
    policy_source_id: 'src1',
    policy_url: 'https://example.com/privacy',
    analyzed_at: new Date('2026-09-01T00:00:00Z'),
    shares_with_third_parties: true,
    shares_evidence: 'e',
    sells_data: false,
    sells_evidence: 'e',
    data_anonymized: null,
    anonymized_evidence: null,
    data_retention: null,
    user_rights: [],
    overall_score: 8,
    summary: 'current',
    highlights: null,
    no_meaningful_policy: false,
    ...overrides,
  };
}

let server: Server;
let base: string;
// The check cache is module-level, so each test uses its own domain.
let n = 0;
const nextDomain = () => `site${++n}.example`;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', publicRouter);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  getSiteByDomain.mockReset().mockImplementation(async (domain: string) => ({ id: `site-${domain}`, domain }));
  getLatestAnalysis.mockReset().mockImplementation(async () => analysisRow());
  getUpcomingAnalysis.mockReset().mockImplementation(async () => null);
  getTermsDocs.mockReset().mockImplementation(async () => []);
  addCandidate.mockReset().mockImplementation(async () => ({ id: 'c1' }));
});

describe('GET /check/:domain upcoming', () => {
  it('omits the upcoming key entirely when there is no announced policy', async () => {
    const res = await fetch(`${base}/check/${nextDomain()}`);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.found).toBe(true);
    // Absent, not null: shipped extension builds must see the same payload.
    expect('upcoming' in body).toBe(false);
    expect(getUpcomingAnalysis).toHaveBeenCalledWith('src1');
  });

  it('includes effectiveAt, policyUrl and the upcoming analysis alongside the current one', async () => {
    getUpcomingAnalysis.mockImplementation(async () =>
      analysisRow({
        id: 'a2',
        overall_score: 4,
        summary: 'upcoming',
        policy_url: 'https://example.com/privacy-2026',
        effective_at: new Date('2026-10-01T00:00:00Z'),
      }),
    );

    const body = await (await fetch(`${base}/check/${nextDomain()}`)).json();

    expect(body.analysis.overallScore).toBe(8);
    expect(body.policyUrl).toBe('https://example.com/privacy');
    expect(body.upcoming).toMatchObject({
      effectiveAt: '2026-10-01T00:00:00.000Z',
      policyUrl: 'https://example.com/privacy-2026',
      analysis: { overallScore: 4, summary: 'upcoming' },
    });
  });

  it('does not look for an upcoming policy when the site is not found', async () => {
    getLatestAnalysis.mockImplementation(async () => null);

    const body = await (await fetch(`${base}/check/${nextDomain()}`)).json();

    expect(body.found).toBe(false);
    expect(getUpcomingAnalysis).not.toHaveBeenCalled();
  });
});

describe('GET /check/:domain privacy and terms', () => {
  it('labels the privacy policy and omits terms when the site has no ToS', async () => {
    getLatestAnalysis.mockImplementation(async () => analysisRow({ policy_type: 'privacy_policy' }));
    const body = await (await fetch(`${base}/check/${nextDomain()}`)).json();

    expect(body.documentType).toBe('privacy_policy');
    // Absent, not null: shipped extension builds must see the same payload.
    expect('terms' in body).toBe(false);
  });

  const termsRow = (o: Record<string, unknown>) => ({
    ...analysisRow({ policy_type: 'terms_of_service', ...o }),
    product: null,
    path_prefix: null,
    ...o,
  });

  it('sends the default ToS as terms and every ToS as termsDocs', async () => {
    getLatestAnalysis.mockImplementation(async () => analysisRow({ policy_type: 'privacy_policy', overall_score: 5 }));
    getTermsDocs.mockImplementation(async () => [
      termsRow({ id: 'a2', policy_source_id: 'src2', policy_url: 'https://example.com/terms',
        analyzed_at: new Date('2026-09-20T00:00:00Z'), overall_score: 3, summary: 'terms' }),
      termsRow({ id: 'a3', policy_source_id: 'src3', policy_url: 'https://example.com/biz',
        analyzed_at: new Date('2026-11-10T00:00:00Z'), overall_score: 2, summary: 'biz',
        product: 'Business Terms', path_prefix: '/business-hub' }),
    ]);
    const body = await (await fetch(`${base}/check/${nextDomain()}`)).json();

    // The top-level fields older extensions read are still the privacy policy.
    expect(body.analysis.overallScore).toBe(5);
    expect(body.policyUrl).toBe('https://example.com/privacy');
    expect(body.terms).toEqual({
      policyUrl: 'https://example.com/terms',
      lastAnalyzed: '2026-09-20T00:00:00.000Z',
      analysis: expect.objectContaining({ overallScore: 3, summary: 'terms' }),
    });
    expect(body.termsDocs).toEqual([
      { label: 'Terms of Service', policyUrl: 'https://example.com/terms', lastAnalyzed: '2026-09-20T00:00:00.000Z',
        analysis: expect.objectContaining({ overallScore: 3 }) },
      { label: 'Business Terms', pathPrefix: '/business-hub', policyUrl: 'https://example.com/biz',
        lastAnalyzed: '2026-11-10T00:00:00.000Z', analysis: expect.objectContaining({ overallScore: 2 }) },
    ]);
  });

  it('never sends a path-scoped ToS as the legacy terms field', async () => {
    getLatestAnalysis.mockImplementation(async () => analysisRow({ policy_type: 'privacy_policy', overall_score: 7 }));
    getTermsDocs.mockImplementation(async () => [
      termsRow({ policy_url: 'https://example.com/biz', product: 'Business Terms', path_prefix: '/business-hub' }),
    ]);
    const body = await (await fetch(`${base}/check/${nextDomain()}`)).json();
    expect('terms' in body).toBe(false);
    expect(body.termsDocs).toHaveLength(1);
  });

  it('labels a ToS-only site and omits the legacy terms field', async () => {
    getLatestAnalysis.mockImplementation(async () => analysisRow({ policy_type: 'terms_of_service' }));
    const body = await (await fetch(`${base}/check/${nextDomain()}`)).json();

    expect(body.documentType).toBe('terms_of_service');
    expect('terms' in body).toBe(false);
  });

  it('omits termsDocs when the site has no ToS', async () => {
    getLatestAnalysis.mockImplementation(async () => analysisRow({ policy_type: 'privacy_policy' }));
    const body = await (await fetch(`${base}/check/${nextDomain()}`)).json();
    expect('termsDocs' in body).toBe(false);
  });
});

describe('POST /request/:domain', () => {
  const post = (domain: string, body?: unknown) =>
    fetch(`${base}/request/${domain}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it.each([
    ['a private address', { url: 'https://shop.example/orders/9912?token=secret#pay' }],
    ['a policy page address', { url: 'https://shop.example/legal/privacy' }],
    ['a malformed address', { url: 'not a url' }],
    ['an empty object', {}],
    ['no body', undefined],
  ])('stores only the domain when sent %s', async (_label, body) => {
    getLatestAnalysis.mockImplementation(async () => null);
    const domain = nextDomain();

    const res = await post(domain, body);

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ domain, candidateId: 'c1', status: 'requested' });
    expect(addCandidate.mock.calls).toEqual([[domain, 'privacy_policy', { notes: 'requested via extension', keepExisting: true }]]);
  });

  it('stores only the domain when re-checking a covered site', async () => {
    getLatestAnalysis.mockImplementation(async () => analysisRow({ analyzed_at: new Date('2020-01-01T00:00:00Z') }));
    const domain = nextDomain();

    const res = await post(domain, { url: `https://${domain}/orders/9912?token=secret` });

    expect(res.status).toBe(202);
    expect((await res.json()).status).toBe('refresh_requested');
    expect(addCandidate.mock.calls).toEqual([
      [domain, 'privacy_policy', { notes: 'refresh requested via extension', refreshRequested: true, keepExisting: true }],
    ]);
  });

  it.each(['192.168.68.50', 'localhost', '2130706433', 'printer.lan', 'nas.local', 'printer'])(
    'refuses %s, which is not a public website',
    async (domain) => {
      const res = await post(domain, {});

      expect(res.status).toBe(400);
      expect(addCandidate).not.toHaveBeenCalled();
    },
  );
});
