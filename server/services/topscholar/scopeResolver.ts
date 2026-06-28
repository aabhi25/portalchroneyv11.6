import { sql, eq, and } from 'drizzle-orm';
import { db } from '../../db';
import { topscholarCpMappings } from '@shared/schema';

/**
 * Grade-scoped TopScholar widget (Option A).
 *
 * A TopScholar client embeds ONE universal widget snippet; their portal injects
 * the logged-in student's board / medium / grade as data attributes. Those values
 * arrive on each chat request and are resolved here into the set of cp_id(s) that
 * make up that student's curriculum, via the admin-maintained
 * `topscholar_cp_mappings` table. RAG retrieval is then hard-filtered to those
 * cp_ids so a student only ever sees their own grade's content.
 *
 * Matching is case-insensitive and whitespace-trimmed on whichever of
 * board/medium/grade/subject the portal supplied. A grade can legitimately map to
 * MULTIPLE cp_ids (one pack per subject), so this always returns a set. When a
 * subject is supplied it narrows that set to the matching pack(s): a subject maps
 * 1:1 to a content pack, and the pack's human name (cp_name, e.g. "6th CBSE
 * Mathematics") is matched case-insensitively against the supplied subject.
 */
export interface StudentScope {
  board?: string | null;
  medium?: string | null;
  grade?: string | null;
  subject?: string | null;
}

function norm(v?: string | null): string {
  return (v ?? '').trim();
}

/** True when the portal supplied at least one scoping value. */
export function hasScope(scope: StudentScope): boolean {
  return !!(norm(scope.board) || norm(scope.medium) || norm(scope.grade) || norm(scope.subject));
}

/**
 * Resolve a student's board/medium/grade to the cp_id(s) for that curriculum.
 * Returns a de-duplicated list; an EMPTY list means the supplied scope matched no
 * synced package (the caller should refuse rather than fall back to whole-account).
 */
export async function resolveCpIdsForScope(
  businessAccountId: string,
  scope: StudentScope,
): Promise<string[]> {
  const board = norm(scope.board);
  const medium = norm(scope.medium);
  const grade = norm(scope.grade);
  const subject = norm(scope.subject);

  const conditions = [eq(topscholarCpMappings.businessAccountId, businessAccountId)];
  if (board) conditions.push(sql`lower(trim(${topscholarCpMappings.board})) = lower(${board})`);
  if (medium) conditions.push(sql`lower(trim(${topscholarCpMappings.medium})) = lower(${medium})`);
  if (grade) conditions.push(sql`lower(trim(${topscholarCpMappings.grade})) = lower(${grade})`);
  // Subject narrows to a single pack. Prefer the CMS subject name (the `subject`
  // column, captured at resolve/sync time), and fall back to the legacy `cp_name`
  // so portals still passing the old cp_name-style value keep matching. A supplied
  // subject that matches neither resolves to no pack (so it fails closed).
  if (subject) {
    conditions.push(
      sql`(lower(trim(${topscholarCpMappings.subject})) = lower(${subject}) OR lower(trim(${topscholarCpMappings.cpName})) = lower(${subject}))`,
    );
  }

  const rows = await db
    .select({ cpId: topscholarCpMappings.cpId })
    .from(topscholarCpMappings)
    .where(and(...conditions));

  return Array.from(new Set(rows.map((r) => r.cpId).filter(Boolean)));
}
