import { pool } from '../client.js';
import { DOMAIN_WIDE, IN_FORCE, STORE_ONLY_TYPE_LIST } from './analyses.js';
import type { PolicyCandidateRow, PolicyType } from '@term-checker/shared';

export async function listCandidates(): Promise<PolicyCandidateRow[]> {
  const { rows } = await pool.query<PolicyCandidateRow>(
    'SELECT * FROM policy_candidates ORDER BY priority, added_at'
  );
  return rows;
}

export async function listPendingCandidates(): Promise<PolicyCandidateRow[]> {
  // Candidates that don't yet have a completed analysis.
  // Matched against policy_sources by URL (if known) or by domain + type + product.
  const { rows } = await pool.query<PolicyCandidateRow>(`
    SELECT c.*
    FROM policy_candidates c
    WHERE NOT EXISTS (
      SELECT 1
      FROM policy_sources ps
      JOIN sites s ON s.id = ps.site_id
      JOIN policy_analyses pa ON pa.policy_source_id = ps.id AND pa.status = 'done'
      WHERE
        s.domain = c.domain
        AND ps.policy_type = c.policy_type
        AND ps.product IS NOT DISTINCT FROM c.product
        AND (c.url IS NULL OR ps.url = c.url)
    )
    ORDER BY c.priority, c.added_at
  `);
  return rows;
}

export async function getCandidateByDomain(
  domain: string,
  policyType: PolicyType = 'privacy_policy',
): Promise<PolicyCandidateRow | null> {
  const { rows } = await pool.query<PolicyCandidateRow>(
    `SELECT * FROM policy_candidates
     WHERE domain = $1 AND policy_type = $2
     ORDER BY added_at ASC
     LIMIT 1`,
    [domain, policyType]
  );
  return rows[0] ?? null;
}

export async function addCandidate(
  domain: string,
  policyType: PolicyType,
  opts: {
    name?: string | null;
    product?: string | null;
    url?: string | null;
    priority?: number;
    notes?: string | null;
    // Mark the row as awaiting a re-check. Only meaningful for domains we have
    // already analyzed; a first-time request leaves it NULL.
    refreshRequested?: boolean;
    // For requests from strangers: never replace the priority or notes (such as
    // "skip:blocked") already on the row.
    keepExisting?: boolean;
  } = {},
): Promise<PolicyCandidateRow> {
  const { rows } = await pool.query<PolicyCandidateRow>(
    `INSERT INTO policy_candidates (domain, policy_type, name, product, url, priority, notes, refresh_requested_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8::boolean THEN NOW() ELSE NULL END)
     ON CONFLICT (domain, policy_type, COALESCE(product, ''))
     DO UPDATE SET
       name     = COALESCE(EXCLUDED.name,    policy_candidates.name),
       url      = COALESCE(EXCLUDED.url,     policy_candidates.url),
       priority = CASE WHEN $9::boolean THEN policy_candidates.priority ELSE EXCLUDED.priority END,
       notes    = CASE WHEN $9::boolean THEN COALESCE(policy_candidates.notes, EXCLUDED.notes)
                       ELSE COALESCE(EXCLUDED.notes, policy_candidates.notes) END,
       -- Keep the first pending refresh timestamp: repeat clicks shouldn't
       -- push the row to the back of an added_at-ordered queue.
       refresh_requested_at = COALESCE(policy_candidates.refresh_requested_at, EXCLUDED.refresh_requested_at)
     RETURNING *`,
    [
      domain,
      policyType,
      opts.name ?? null,
      opts.product ?? null,
      opts.url ?? null,
      opts.priority ?? 5,
      opts.notes ?? null,
      opts.refreshRequested === true,
      opts.keepExisting === true,
    ]
  );
  return rows[0]!;
}

// Rows a user asked us to re-check. Unlike listPendingCandidates these are
// domains we already have an analysis for, so the "uncovered" predicate every
// batch query uses will never surface them.
export async function listRefreshRequested(): Promise<PolicyCandidateRow[]> {
  const { rows } = await pool.query<PolicyCandidateRow>(
    `SELECT * FROM policy_candidates
     WHERE refresh_requested_at IS NOT NULL
     ORDER BY refresh_requested_at ASC`
  );
  return rows;
}

export interface PendingRefresh {
  candidate_id: string;
  domain: string;
  policy_type: string;
  refresh_requested_at: Date;
  policy_source_id: string;
  url: string;
  policy_id: string | null;
  content_hash: string | null;
  char_count: number | null;
  analyzed_at: Date;
}

// Pending re-checks with the policy source to fetch again. The source must be
// the one the popup shows, so this picks it exactly as getLatestAnalysis does:
// through policy_source_sites, so a site covered by a parent company's policy
// (claude.ai -> anthropic.com) is found too.
export async function listPendingRefreshes(limit: number | null = null): Promise<PendingRefresh[]> {
  const { rows } = await pool.query<PendingRefresh>(
    `SELECT
       c.id   AS candidate_id,
       c.domain,
       c.policy_type,
       c.refresh_requested_at,
       ps.id  AS policy_source_id,
       ps.url,
       p.id   AS policy_id,
       p.content_hash,
       p.char_count,
       pa.analyzed_at
     FROM policy_candidates c
     JOIN sites s ON s.domain = c.domain
     JOIN LATERAL (
       SELECT pa.policy_source_id, pa.analyzed_at
       FROM policy_analyses pa
       JOIN policies p ON p.id = pa.policy_id
       JOIN policy_sources ps ON ps.id = pa.policy_source_id
       JOIN policy_source_sites pss ON pss.policy_source_id = pa.policy_source_id
       WHERE pss.site_id = s.id AND pa.status = 'done'
         AND ps.policy_type NOT IN (${STORE_ONLY_TYPE_LIST})
         AND ${DOMAIN_WIDE('pss')}
         AND ${IN_FORCE}
       ORDER BY (ps.policy_type = 'privacy_policy') DESC, (ps.product IS NULL) DESC, pa.analyzed_at DESC
       LIMIT 1
     ) pa ON TRUE
     JOIN policy_sources ps ON ps.id = pa.policy_source_id
     LEFT JOIN policies p ON p.policy_source_id = ps.id AND p.is_current = TRUE
     WHERE c.refresh_requested_at IS NOT NULL
     ORDER BY c.refresh_requested_at ASC
     LIMIT $1`,
    [limit]
  );
  return rows;
}

// Until 2026-12-28 the extension's requests stored the full address of the page
// someone was on, which can be private (an order, a sign-in link). Never open it.
export function hasPageAddress(notes: string | null): boolean {
  return /requested (via|from) extension/i.test(notes ?? '');
}

// Called by the refresh runner once the source has been re-fetched, whether or
// not the content actually changed - the request has been serviced either way.
export async function clearRefreshRequest(id: string): Promise<void> {
  await pool.query(
    'UPDATE policy_candidates SET refresh_requested_at = NULL WHERE id = $1',
    [id]
  );
}

export async function removeCandidate(id: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    'DELETE FROM policy_candidates WHERE id = $1',
    [id]
  );
  return (rowCount ?? 0) > 0;
}
