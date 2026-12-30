import { readdir, readFile } from 'fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The SQL tests need a real Postgres and wipe it, so they run only when
// TEST_DATABASE_URL names a throwaway database on this computer. DATABASE_URL
// is never used.
const testUrl = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? '';
  const local = url !== '' && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname);
  process.env.DATABASE_URL = local ? url : 'postgres://nobody@127.0.0.1:1/none';
  process.env.ADMIN_SECRET = 'test-secret';
  return local ? url : '';
});

const { pool } = await import('../client.js');
const { addCandidate, hasPageAddress, listPendingRefreshes } = await import('./candidates.js');

afterAll(() => pool.end());

describe('hasPageAddress', () => {
  it.each(['requested via extension', 'requested from extension', 'skip:blocked (requested via extension)'])(
    'is true for "%s"', (notes) => expect(hasPageAddress(notes)).toBe(true));
  it.each([null, '', 'seeded from top 1000'])('is false for %j', (notes) =>
    expect(hasPageAddress(notes)).toBe(false));
});

describe.skipIf(!testUrl)('against a real database', () => {
  beforeAll(async () => {
    const dir = new URL('../migrations/', import.meta.url);
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(await readFile(new URL(file, dir), 'utf8'));
    }
  });
  beforeEach(() => pool.query('TRUNCATE sites, policy_candidates CASCADE'));

  const id = async (sql: string, values: unknown[]) =>
    (await pool.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id;

  async function analyzed(siteId: string, url: string, type: string, when: string) {
    const source = await id('INSERT INTO policy_sources (site_id, url, policy_type) VALUES ($1, $2, $3)', [siteId, url, type]);
    await pool.query('INSERT INTO policy_source_sites (policy_source_id, site_id) VALUES ($1, $2)', [source, siteId]);
    const policy = await id(
      `INSERT INTO policies (policy_source_id, raw_text, content_hash, char_count, is_current)
       VALUES ($1, 't', $2, 1, TRUE)`, [source, url]);
    await pool.query(
      `INSERT INTO policy_analyses (policy_id, policy_source_id, site_id, status, analyzed_at, model_used, prompt_version, raw_response)
       VALUES ($1, $2, $3, 'done', $4, 'test', 'test', '{}')`, [policy, source, siteId, when]);
    return source;
  }

  it("a stranger's request keeps the notes and priority already there", async () => {
    await addCandidate('a.com', 'privacy_policy', { priority: 1, notes: 'skip:blocked' });
    const row = await addCandidate('a.com', 'privacy_policy', {
      notes: 'requested via extension', refreshRequested: true, keepExisting: true,
    });
    expect(row).toMatchObject({ priority: 1, notes: 'skip:blocked' });
    expect(row.refresh_requested_at).not.toBeNull();
  });

  it('an admin can still change the notes and priority', async () => {
    await addCandidate('a.com', 'privacy_policy', { priority: 1, notes: 'skip:blocked' });
    expect(await addCandidate('a.com', 'privacy_policy', { priority: 7, notes: 'try again' }))
      .toMatchObject({ priority: 7, notes: 'try again' });
  });

  it('finds the re-check of a site covered by a parent company, and picks its privacy policy', async () => {
    const parent = await id('INSERT INTO sites (domain) VALUES ($1)', ['parent.com']);
    const child = await id('INSERT INTO sites (domain) VALUES ($1)', ['child.com']);
    const privacy = await analyzed(parent, 'https://parent.com/privacy', 'privacy_policy', '2026-01-01');
    const terms = await analyzed(parent, 'https://parent.com/terms', 'terms_of_service', '2026-06-01');
    for (const source of [privacy, terms]) {
      await pool.query('INSERT INTO policy_source_sites (policy_source_id, site_id) VALUES ($1, $2)', [source, child]);
    }
    for (const domain of ['parent.com', 'child.com']) {
      await addCandidate(domain, 'privacy_policy', { refreshRequested: true, keepExisting: true });
    }
    const pending = await listPendingRefreshes();
    expect(pending.map((r) => [r.domain, r.url]).sort()).toEqual([
      ['child.com', 'https://parent.com/privacy'],
      ['parent.com', 'https://parent.com/privacy'],
    ]);
    expect(await listPendingRefreshes(1)).toHaveLength(1);
  });
});
