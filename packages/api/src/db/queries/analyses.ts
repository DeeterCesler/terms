import { pool, type Queryable } from '../client.js';
import type { PolicyAnalysisRow, AnalysisResult } from '@term-checker/shared';

// Store-only policy types are analyzed through non-privacy lenses (license,
// recruitment, and HIPAA each have their own schema; 'other' is a generic
// catch-all for legal docs like customer agreements) and stored with the
// privacy columns left NULL.
// They live in the same tables but must never surface in any public read path,
// or they shadow a site's real privacy notice in /check, the rankings, and
// coverage stats. Keep every store-only filter below pointed at this one list.
export const STORE_ONLY_POLICY_TYPES = [
  'license',
  'recruitment_notice',
  'hipaa_notice',
  'other',
] as const;
export const STORE_ONLY_TYPE_LIST = STORE_ONLY_POLICY_TYPES.map((t) => `'${t}'`).join(', ');

// An announced upcoming policy (migration 010) is analyzed ahead of time, so its
// analysis is the newest one for the source. Every public read path that picks
// "the latest analysis" must filter on this or the upcoming policy goes live the
// moment it is ingested. Once effective_at passes, the row qualifies on its own:
// that is the whole promotion mechanism. Expects policies aliased as `p`.
export const IN_FORCE = '(p.effective_at IS NULL OR p.effective_at <= NOW())';

// A site link with a path_prefix (migration 014) applies only to pages under
// that path on that site (chatgpt.com/business-hub), so every domain-level read
// path skips it; it reaches the extension only through getTermsDocs. Pass the
// policy_source_sites alias.
export const DOMAIN_WIDE = (alias: string) => `${alias}.path_prefix IS NULL`;

export type LatestAnalysisRow = PolicyAnalysisRow & { policy_url: string; policy_type: string };

export async function getLatestAnalysis(
  siteId: string,
  db: Queryable = pool,
): Promise<LatestAnalysisRow | null> {
  // Join through policy_source_sites so shared corporate policies (e.g. Disney
  // covering espn.com, disneyplus.com, etc.) surface for every brand site.
  // Store-only analyses (license, recruitment, generic 'other'; privacy columns
  // are NULL) must never win here or they shadow the real privacy notice in the popup.
  // A privacy policy beats any other visible type (terms_of_service) regardless of
  // age; other types only surface for sites with no privacy analysis at all.
  const { rows } = await db.query<LatestAnalysisRow>(
    `SELECT pa.*, COALESCE(p.url, ps.url) AS policy_url, ps.policy_type
     FROM policy_analyses pa
     JOIN policies p ON p.id = pa.policy_id
     JOIN policy_sources ps ON ps.id = pa.policy_source_id
     JOIN policy_source_sites pss ON pss.policy_source_id = pa.policy_source_id
     WHERE pss.site_id = $1 AND pa.status = 'done'
       AND ps.policy_type NOT IN (${STORE_ONLY_TYPE_LIST})
       AND ${DOMAIN_WIDE('pss')}
       AND ${IN_FORCE}
     ORDER BY (ps.policy_type = 'privacy_policy') DESC, (ps.product IS NULL) DESC, pa.analyzed_at DESC
     LIMIT 1`,
    [siteId]
  );
  return rows[0] ?? null;
}

export type TermsDocRow = LatestAnalysisRow & { product: string | null; path_prefix: string | null };

/**
 * Every Terms of Service that applies to a site, one row per source (its newest
 * in-force analysis), in display order:
 *   1. site-wide terms, unlabeled (product IS NULL) before labeled ones such as
 *      "Seller", newest first; the first of these is the site's default Terms;
 *   2. path-scoped terms, longest prefix first, so the extension can take the
 *      first prefix that matches the tab.
 */
export async function getTermsDocs(
  siteId: string,
  db: Queryable = pool,
): Promise<TermsDocRow[]> {
  const { rows } = await db.query<TermsDocRow>(
    `SELECT * FROM (
       SELECT DISTINCT ON (ps.id) pa.*, COALESCE(p.url, ps.url) AS policy_url, ps.policy_type,
              ps.product, pss.path_prefix
       FROM policy_analyses pa
       JOIN policies p ON p.id = pa.policy_id
       JOIN policy_sources ps ON ps.id = pa.policy_source_id
       JOIN policy_source_sites pss ON pss.policy_source_id = pa.policy_source_id
       WHERE pss.site_id = $1 AND pa.status = 'done'
         AND ps.policy_type = 'terms_of_service'
         AND ${IN_FORCE}
       ORDER BY ps.id, pa.analyzed_at DESC
     ) t
     ORDER BY (t.path_prefix IS NULL) DESC, length(t.path_prefix) DESC NULLS FIRST,
              (t.product IS NULL) DESC, t.analyzed_at DESC`,
    [siteId]
  );
  return rows;
}

/** Display name for a Terms document: "Terms of Service", or its product label. */
export function termsLabel(product: string | null): string {
  const p = product?.trim();
  if (!p) return 'Terms of Service';
  return /\b(terms|agreement|conditions|policy)\b/i.test(p) ? p : `${p} Terms`;
}


export type UpcomingAnalysisRow = PolicyAnalysisRow & { policy_url: string; effective_at: Date };

/**
 * The announced, not-yet-in-force policy for a source, if one has been analyzed.
 * Scoped to a single source (the one /check is already showing) so a site with
 * several sources never pairs its current privacy policy with some other
 * document's upcoming version. Soonest effective date wins; within that, the
 * newest analysis.
 */
export async function getUpcomingAnalysis(
  policySourceId: string,
  db: Queryable = pool,
): Promise<UpcomingAnalysisRow | null> {
  const { rows } = await db.query<UpcomingAnalysisRow>(
    `SELECT pa.*, COALESCE(p.url, ps.url) AS policy_url, p.effective_at
     FROM policy_analyses pa
     JOIN policies p ON p.id = pa.policy_id
     JOIN policy_sources ps ON ps.id = pa.policy_source_id
     WHERE pa.policy_source_id = $1 AND pa.status = 'done'
       AND ps.policy_type NOT IN (${STORE_ONLY_TYPE_LIST})
       AND p.effective_at > NOW()
     ORDER BY p.effective_at ASC, pa.analyzed_at DESC
     LIMIT 1`,
    [policySourceId]
  );
  return rows[0] ?? null;
}

export async function getAnalysisHistory(siteId: string): Promise<PolicyAnalysisRow[]> {
  const { rows } = await pool.query<PolicyAnalysisRow>(
    `SELECT DISTINCT pa.*
     FROM policy_analyses pa
     JOIN policies p ON p.id = pa.policy_id
     JOIN policy_sources ps ON ps.id = pa.policy_source_id
     JOIN policy_source_sites pss ON pss.policy_source_id = pa.policy_source_id
     WHERE pss.site_id = $1 AND pa.status = 'done'
       AND ps.policy_type NOT IN (${STORE_ONLY_TYPE_LIST})
       AND ${DOMAIN_WIDE('pss')}
       AND ${IN_FORCE}
     ORDER BY pa.analyzed_at DESC`,
    [siteId]
  );
  return rows;
}

export async function insertAnalysis(
  policyId: string,
  siteId: string,
  policySourceId: string,
  result: AnalysisResult,
  rawResponse: unknown,
  modelUsed: string,
  promptVersion: string,
  db: Queryable = pool,
): Promise<PolicyAnalysisRow> {
  const { rows } = await db.query<PolicyAnalysisRow>(
    `INSERT INTO policy_analyses (
       policy_id, site_id, policy_source_id, model_used, prompt_version,
       shares_with_third_parties, shares_evidence,
       sells_data, sells_evidence,
       data_anonymized, anonymized_evidence,
       data_retention, user_rights, overall_score, summary, highlights,
       no_meaningful_policy, raw_response, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'done')
     RETURNING *`,
    [
      policyId, siteId, policySourceId, modelUsed, promptVersion,
      result.shares_with_third_parties.value, result.shares_with_third_parties.evidence,
      result.sells_data.value, result.sells_data.evidence,
      result.data_anonymized.value, result.data_anonymized.evidence,
      result.data_retention,
      JSON.stringify(result.user_rights),
      result.overall_score,
      result.summary,
      result.highlights && result.highlights.length > 0 ? JSON.stringify(result.highlights) : null,
      // Omitted in the result means "not flagged", not "not assessed" — an
      // analysis that ran under this prompt version did consider the question.
      result.no_meaningful_policy ?? false,
      JSON.stringify(rawResponse),
    ]
  );
  return rows[0]!;
}

export async function updateAnalysisHighlights(
  analysisId: string,
  highlights: Array<{ kind: 'good' | 'bad'; text: string }>,
): Promise<void> {
  await pool.query(
    `UPDATE policy_analyses SET highlights = $1 WHERE id = $2`,
    [highlights.length > 0 ? JSON.stringify(highlights) : null, analysisId]
  );
}

// Phrases the analyzer uses when the fetched text isn't a real privacy policy
// (homepage shell, 404, parking page, support center, etc.). Excluding these
// from the worst-5 list keeps fetch failures from being charged against the
// site they're standing in for.
const FETCH_ISSUE_REGEX =
  '(fetched (content|text)|not (a|the) privacy policy|404 error|marketing homepage|landing page|re-?fetch|re-?mapped|hugedomains|domain[- ]for[- ]sale|support center menu|legals?[- ]index|table of contents|shell html|product nav|cookie banner|nav garbage|broken fetch|wrong document|domain redirected)';

export interface RankingRow {
  domain: string;
  overall_score: number;
  summary: string;
  shared_domains: string[];
}

// The two document types the public site ranks and counts separately.
export type RankedPolicyType = 'privacy_policy' | 'terms_of_service';

export async function getRankings(
  limit: number,
  policyType: RankedPolicyType = 'privacy_policy',
): Promise<{
  best: RankingRow[];
  worst: RankingRow[];
}> {
  // Dedupe by policy_source_id so a shared corporate policy (Disney covering
  // disney.com, disneyplus.com, espn.com) is one row, not three. The primary
  // site (policy_source_sites.is_primary) is what gets displayed; the other
  // member domains travel along as shared_domains for the "Also covers" badge.
  // Ties broken by most recent analysis (so freshly-rescored sites win). Bad
  // fetches (homepage shells, 404s, parking pages) are excluded from the worst
  // list. Same filter runs on best for symmetry.
  const baseQuery = (direction: 'DESC' | 'ASC') => `
    WITH latest AS (
      SELECT pa.policy_source_id, MAX(pa.analyzed_at) AS latest_at
      FROM policy_analyses pa
      JOIN policies p ON p.id = pa.policy_id
      WHERE pa.status = 'done' AND pa.overall_score IS NOT NULL
        AND ${IN_FORCE}
      GROUP BY pa.policy_source_id
    ),
    primary_site AS (
      SELECT pss.policy_source_id, s.domain
      FROM policy_source_sites pss
      JOIN sites s ON s.id = pss.site_id
      WHERE pss.is_primary = TRUE
        AND ${DOMAIN_WIDE('pss')}
    ),
    shared AS (
      SELECT pss.policy_source_id,
             COALESCE(
               array_agg(s.domain ORDER BY s.domain) FILTER (WHERE pss.is_primary = FALSE),
               ARRAY[]::text[]
             ) AS others
      FROM policy_source_sites pss
      JOIN sites s ON s.id = pss.site_id
      GROUP BY pss.policy_source_id
    )
    SELECT ps_site.domain,
           pa.overall_score,
           pa.summary,
           shared.others AS shared_domains
    FROM policy_analyses pa
    JOIN latest ON latest.policy_source_id = pa.policy_source_id AND latest.latest_at = pa.analyzed_at
    JOIN policies p ON p.id = pa.policy_id
    JOIN policy_sources src ON src.id = pa.policy_source_id
    JOIN primary_site ps_site ON ps_site.policy_source_id = pa.policy_source_id
    JOIN shared ON shared.policy_source_id = pa.policy_source_id
    WHERE pa.status = 'done'
      AND src.policy_type = $3
      AND ps_site.domain <> 'terms-vzh0.onrender.com'
      AND p.char_count >= 2000
      AND COALESCE(pa.summary, '') !~* $2
      AND ${IN_FORCE}
    ORDER BY pa.overall_score ${direction}, pa.analyzed_at DESC
    LIMIT $1`;

  const { rows: best } = await pool.query<RankingRow>(
    baseQuery('DESC'),
    [limit, FETCH_ISSUE_REGEX, policyType]
  );
  const { rows: worst } = await pool.query<RankingRow>(
    baseQuery('ASC'),
    [limit, FETCH_ISSUE_REGEX, policyType]
  );
  return { best, worst };
}

export interface CoverageStats {
  sites_covered: number;
  sites_queued: number;
  last_analyzed_at: Date | null;
  last_added_domain: string | null;
}

export async function getCoverageStats(
  policyType: RankedPolicyType = 'privacy_policy',
): Promise<CoverageStats> {
  // Counts "good" coverage only: same quality filter as getRankings (no thin
  // policies, no fetch-issue summaries, no self-domain). Keeps the public
  // total honest about what visitors can actually look up.
  const { rows } = await pool.query<{
    sites_covered: string;
    sites_queued: string;
    last_analyzed_at: Date | null;
    last_added_domain: string | null;
  }>(
    `WITH good_sources AS (
       SELECT DISTINCT pa.policy_source_id
       FROM policy_analyses pa
       JOIN policies p ON p.id = pa.policy_id
       JOIN policy_sources ps ON ps.id = pa.policy_source_id
       WHERE pa.status = 'done'
         AND pa.overall_score IS NOT NULL
         AND ps.policy_type = $2
         AND p.char_count >= 2000
         AND COALESCE(pa.summary, '') !~* $1
         AND ${IN_FORCE}
     ),
     covered_sites AS (
       SELECT DISTINCT pss.site_id
       FROM policy_source_sites pss
       JOIN sites s ON s.id = pss.site_id
       WHERE pss.policy_source_id IN (SELECT policy_source_id FROM good_sources)
         AND ${DOMAIN_WIDE('pss')}
         AND s.domain <> 'terms-vzh0.onrender.com'
     )
     SELECT
       (SELECT COUNT(*) FROM covered_sites) AS sites_covered,
       (SELECT COUNT(*)
          FROM policy_candidates c
          WHERE c.policy_type = $2
            AND NOT EXISTS (
            SELECT 1
            FROM policy_sources ps
            JOIN sites s ON s.id = ps.site_id
            JOIN policy_analyses pa ON pa.policy_source_id = ps.id AND pa.status = 'done'
            WHERE s.domain = c.domain
              AND ps.policy_type = c.policy_type
              AND ps.product IS NOT DISTINCT FROM c.product
              AND (c.url IS NULL OR ps.url = c.url)
          )
       ) AS sites_queued,
       (SELECT MAX(pa.analyzed_at)
          FROM policy_analyses pa
          JOIN policies p ON p.id = pa.policy_id
          WHERE pa.status = 'done'
            AND pa.policy_source_id IN (SELECT policy_source_id FROM good_sources)
            AND ${IN_FORCE}
       ) AS last_analyzed_at,
       (SELECT s.domain
          FROM policy_analyses pa
          JOIN policies p ON p.id = pa.policy_id
          JOIN policy_sources ps ON ps.id = pa.policy_source_id
          JOIN sites s ON s.id = ps.site_id
          WHERE pa.status = 'done'
            AND pa.policy_source_id IN (SELECT policy_source_id FROM good_sources)
            AND ${IN_FORCE}
          ORDER BY pa.analyzed_at DESC
          LIMIT 1
       ) AS last_added_domain`,
    [FETCH_ISSUE_REGEX, policyType]
  );
  const row = rows[0]!;
  return {
    sites_covered: Number(row.sites_covered),
    sites_queued: Number(row.sites_queued),
    last_analyzed_at: row.last_analyzed_at,
    last_added_domain: row.last_added_domain,
  };
}

export async function insertFailedAnalysis(
  policyId: string,
  siteId: string,
  policySourceId: string,
  errorMessage: string,
  rawResponse: unknown,
  modelUsed: string,
  promptVersion: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO policy_analyses (
       policy_id, site_id, policy_source_id, model_used, prompt_version,
       raw_response, status, error_message
     ) VALUES ($1,$2,$3,$4,$5,$6,'failed',$7)`,
    [policyId, siteId, policySourceId, modelUsed, promptVersion, JSON.stringify(rawResponse), errorMessage]
  );
}
