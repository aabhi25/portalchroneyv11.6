import { and, eq, sql, desc, asc, isNotNull, inArray, gte, lte, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { conversations, messages, topscholarCpMappings } from '@shared/schema';
import { resolveCpIdsForScope, hasScope, type StudentScope } from './scopeResolver';

/**
 * TopScholar student analytics.
 *
 * Every aggregation here is hard-scoped to ONE business account and to
 * curriculum-bound conversations (`topscholar_cp_id IS NOT NULL`). When the
 * caller supplies a board/medium/grade/subject scope we resolve it to the
 * matching cp_id set via the shared scope resolver and filter to it. A supplied
 * scope that matches no synced package returns EMPTY results (fail closed) — it
 * is never widened to the whole account, mirroring widget RAG behaviour.
 *
 * Pending-OTP (`awaiting_verification`) and internal-test conversations are
 * always excluded so analytics reflect real students only.
 */

export interface AnalyticsFilters {
  from?: Date;
  to?: Date;
  scope?: StudentScope;
}

const buildLabel = (board?: string | null, medium?: string | null, grade?: string | null): string =>
  [board, medium, grade].filter(Boolean).join(' · ');

/**
 * Resolve the supplied scope to a cp_id allow-list.
 * - returns `null`  => no scope supplied, do not filter by cp_id (whole account)
 * - returns `[]`    => scope supplied but matched nothing (caller must return empty)
 * - returns [ids]   => filter to these cp_ids
 */
async function resolveScopeCpIds(
  businessAccountId: string,
  scope?: StudentScope,
): Promise<string[] | null> {
  if (scope && hasScope(scope)) {
    return resolveCpIdsForScope(businessAccountId, scope);
  }
  return null;
}

/** Base WHERE conditions shared by every conversation-level aggregation. */
function baseConversationConditions(
  businessAccountId: string,
  cpIds: string[] | null,
  filters: AnalyticsFilters,
): SQL[] {
  const conds: SQL[] = [
    eq(conversations.businessAccountId, businessAccountId),
    isNotNull(conversations.topscholarCpId),
    eq(conversations.awaitingVerification, false),
    sql`${conversations.isInternalTest} = 'false'`,
  ];
  if (cpIds && cpIds.length > 0) conds.push(inArray(conversations.topscholarCpId, cpIds));
  if (filters.from) conds.push(gte(conversations.createdAt, filters.from));
  if (filters.to) conds.push(lte(conversations.createdAt, filters.to));
  return conds;
}

// ---- Cursor (keyset) pagination for the portal pull API -------------------

/** Internal per-request chunk size. Bounds each response without the client
 *  ever choosing a page size — it just follows `nextCursor` until it is null. */
const PORTAL_CHUNK_SIZE = 200;

/** Freshness lag for incremental (`updatedAfter`) pulls: rows touched within
 *  this window are withheld so a cron can never race an in-flight write and
 *  miss or duplicate it. Mirrors the enterprise incremental-export pattern. */
const PORTAL_FRESHNESS_LAG_SECONDS = 60;

export interface Cursored<T> {
  items: T[];
  nextCursor: string | null;
}

/** Decoded keyset cursor: a stable position on the `(updatedAt, key)` sort. */
export interface PortalCursor {
  updatedAt: Date;
  key: string;
}

/** Thrown when a client supplies a malformed cursor (=> 400 at the route). */
export class PortalCursorError extends Error {}

/** Encode an opaque, URL-safe cursor from the last row's sort key. */
export function encodePortalCursor(updatedAt: Date, key: string): string {
  const payload = JSON.stringify({ t: updatedAt.getTime(), k: key });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

/** Decode an opaque cursor. Empty/absent => null (start). Malformed => throws. */
export function decodePortalCursor(raw: unknown): PortalCursor | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new PortalCursorError('cursor must be a string');
  let obj: any;
  try {
    obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new PortalCursorError('malformed cursor');
  }
  if (!obj || typeof obj.t !== 'number' || typeof obj.k !== 'string') {
    throw new PortalCursorError('malformed cursor');
  }
  const updatedAt = new Date(obj.t);
  if (Number.isNaN(updatedAt.getTime())) throw new PortalCursorError('malformed cursor');
  return { updatedAt, key: obj.k };
}

/** Empty/zero shapes used when a supplied scope matches nothing (fail closed). */
const EMPTY_OVERVIEW = {
  totalStudents: 0,
  activeStudents: 0,
  totalConversations: 0,
  totalQuestions: 0,
  avgQuestionsPerStudent: 0,
  sentiment: { positive: 0, neutral: 0, confused: 0, unlabeled: 0 },
};

export type AnalyticsOverview = typeof EMPTY_OVERVIEW;

export async function getOverview(
  businessAccountId: string,
  filters: AnalyticsFilters,
): Promise<AnalyticsOverview> {
  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return EMPTY_OVERVIEW;

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);

  // Conversation-level counts + sentiment in one pass.
  const [convAgg] = await db
    .select({
      totalConversations: sql<number>`count(*)::int`,
      totalStudents: sql<number>`count(distinct coalesce(${conversations.studentId}, ${conversations.id}))::int`,
      positive: sql<number>`count(*) filter (where ${conversations.sentiment} = 'positive')::int`,
      neutral: sql<number>`count(*) filter (where ${conversations.sentiment} = 'neutral')::int`,
      confused: sql<number>`count(*) filter (where ${conversations.sentiment} = 'confused')::int`,
      unlabeled: sql<number>`count(*) filter (where ${conversations.sentiment} is null)::int`,
    })
    .from(conversations)
    .where(and(...conds));

  // Question count = user-role messages on those conversations.
  const [qAgg] = await db
    .select({ totalQuestions: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.role, 'user'), ...conds));

  const totalStudents = convAgg?.totalStudents ?? 0;
  const totalQuestions = qAgg?.totalQuestions ?? 0;

  return {
    totalStudents,
    activeStudents: totalStudents,
    totalConversations: convAgg?.totalConversations ?? 0,
    totalQuestions,
    avgQuestionsPerStudent: totalStudents > 0 ? Math.round((totalQuestions / totalStudents) * 10) / 10 : 0,
    sentiment: {
      positive: convAgg?.positive ?? 0,
      neutral: convAgg?.neutral ?? 0,
      confused: convAgg?.confused ?? 0,
      unlabeled: convAgg?.unlabeled ?? 0,
    },
  };
}

export interface TopQuestionsResult {
  topics: { label: string; count: number }[];
  subtopics: { label: string; count: number }[];
  questions: { text: string; count: number }[];
}

export async function getTopQuestions(
  businessAccountId: string,
  filters: AnalyticsFilters,
  limit = 10,
): Promise<TopQuestionsResult> {
  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return { topics: [], subtopics: [], questions: [] };

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);

  const topicRows = await db
    .select({ label: conversations.category, count: sql<number>`count(*)::int` })
    .from(conversations)
    .where(and(...conds, isNotNull(conversations.category)))
    .groupBy(conversations.category)
    .orderBy(desc(sql`count(*)`))
    .limit(limit);

  const subtopicRows = await db
    .select({ label: conversations.subcategory, count: sql<number>`count(*)::int` })
    .from(conversations)
    .where(and(...conds, isNotNull(conversations.subcategory)))
    .groupBy(conversations.subcategory)
    .orderBy(desc(sql`count(*)`))
    .limit(limit);

  // Most-asked questions: group user messages by normalised text.
  const questionRows = await db
    .select({
      text: sql<string>`min(${messages.content})`,
      count: sql<number>`count(*)::int`,
    })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.role, 'user'), sql`length(trim(${messages.content})) > 0`, ...conds))
    .groupBy(sql`lower(trim(${messages.content}))`)
    .orderBy(desc(sql`count(*)`))
    .limit(limit);

  return {
    topics: topicRows.map((r) => ({ label: r.label || 'Uncategorized', count: r.count })),
    subtopics: subtopicRows.map((r) => ({ label: r.label || 'Other', count: r.count })),
    questions: questionRows.map((r) => ({ text: (r.text || '').slice(0, 240), count: r.count })),
  };
}

export interface CurriculumBreakdown {
  bySubject: { label: string; conversations: number; questions: number }[];
  byGrade: { label: string; conversations: number; questions: number }[];
  byTopic: { label: string; count: number }[];
}

export async function getCurriculumBreakdown(
  businessAccountId: string,
  filters: AnalyticsFilters,
): Promise<CurriculumBreakdown> {
  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return { bySubject: [], byGrade: [], byTopic: [] };

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);

  // Per-cp conversation + question counts, then fold into subject/grade via mappings.
  const perCpConv = await db
    .select({ cpId: conversations.topscholarCpId, count: sql<number>`count(*)::int` })
    .from(conversations)
    .where(and(...conds))
    .groupBy(conversations.topscholarCpId);

  const perCpQ = await db
    .select({ cpId: conversations.topscholarCpId, count: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.role, 'user'), ...conds))
    .groupBy(conversations.topscholarCpId);

  const qByCp = new Map(perCpQ.map((r) => [r.cpId, r.count]));

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId));
  const byCp = new Map(mappings.map((m) => [m.cpId, m]));

  const subjects = new Map<string, { conversations: number; questions: number }>();
  const grades = new Map<string, { conversations: number; questions: number }>();

  for (const row of perCpConv) {
    const cp = row.cpId || '';
    const m = byCp.get(cp);
    const subject = (m?.cpName || m?.label || buildLabel(m?.board, m?.medium, m?.grade) || 'Unmapped').trim() || 'Unmapped';
    const grade = (m?.grade || 'Unknown').trim() || 'Unknown';
    const q = qByCp.get(cp) || 0;

    const s = subjects.get(subject) || { conversations: 0, questions: 0 };
    s.conversations += row.count;
    s.questions += q;
    subjects.set(subject, s);

    const g = grades.get(grade) || { conversations: 0, questions: 0 };
    g.conversations += row.count;
    g.questions += q;
    grades.set(grade, g);
  }

  const topicRows = await db
    .select({ label: conversations.subcategory, count: sql<number>`count(*)::int` })
    .from(conversations)
    .where(and(...conds, isNotNull(conversations.subcategory)))
    .groupBy(conversations.subcategory)
    .orderBy(desc(sql`count(*)`))
    .limit(15);

  return {
    bySubject: Array.from(subjects.entries())
      .map(([label, v]) => ({ label, ...v }))
      .sort((a, b) => b.questions - a.questions),
    byGrade: Array.from(grades.entries())
      .map(([label, v]) => ({ label, ...v }))
      .sort((a, b) => b.questions - a.questions),
    byTopic: topicRows.map((r) => ({ label: r.label || 'Other', count: r.count })),
  };
}

export interface TrendPoint {
  bucket: string;
  conversations: number;
  questions: number;
}

export async function getEngagementTrends(
  businessAccountId: string,
  filters: AnalyticsFilters,
  bucket: 'day' | 'week' = 'day',
): Promise<TrendPoint[]> {
  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return [];

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);
  const unit = bucket === 'week' ? sql`'week'` : sql`'day'`;

  const convRows = await db
    .select({
      bucket: sql<string>`to_char(date_trunc(${unit}, ${conversations.createdAt}), 'YYYY-MM-DD')`,
      count: sql<number>`count(*)::int`,
    })
    .from(conversations)
    .where(and(...conds))
    .groupBy(sql`date_trunc(${unit}, ${conversations.createdAt})`)
    .orderBy(sql`date_trunc(${unit}, ${conversations.createdAt})`);

  // Questions are bucketed by when each question was asked (messages.createdAt),
  // not by conversation creation, so activity lands in the right period even for
  // long-lived conversations.
  const qRows = await db
    .select({
      bucket: sql<string>`to_char(date_trunc(${unit}, ${messages.createdAt}), 'YYYY-MM-DD')`,
      count: sql<number>`count(*)::int`,
    })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.role, 'user'), ...conds))
    .groupBy(sql`date_trunc(${unit}, ${messages.createdAt})`)
    .orderBy(sql`date_trunc(${unit}, ${messages.createdAt})`);

  const qByBucket = new Map(qRows.map((r) => [r.bucket, r.count]));
  return convRows.map((r) => ({
    bucket: r.bucket,
    conversations: r.count,
    questions: qByBucket.get(r.bucket) || 0,
  }));
}

export interface StudentRosterRow {
  studentId: string | null;
  studentName: string | null;
  conversationCount: number;
  questionCount: number;
  lastActive: Date | null;
  curriculumLabel: string;
  grade: string | null;
}

export async function getStudentRoster(
  businessAccountId: string,
  filters: AnalyticsFilters,
  opts: { search?: string | null; limit?: number } = {},
): Promise<StudentRosterRow[]> {
  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return [];

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);
  const search = (opts.search || '').trim();
  if (search) {
    conds.push(sql`(${conversations.studentName} ilike ${'%' + search + '%'} or ${conversations.studentId} ilike ${'%' + search + '%'})`);
  }
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);

  // Group by student. Question count via a correlated count of user messages.
  const rows = await db
    .select({
      studentKey: sql<string>`coalesce(${conversations.studentId}, ${conversations.id})`,
      studentId: sql<string | null>`max(${conversations.studentId})`,
      studentName: sql<string | null>`max(${conversations.studentName})`,
      conversationCount: sql<number>`count(distinct ${conversations.id})::int`,
      questionCount: sql<number>`coalesce(sum((select count(*) from ${messages} m where m.conversation_id = ${conversations.id} and m.role = 'user')), 0)::int`,
      lastActive: sql<Date | null>`max(${conversations.updatedAt})`,
      cpId: sql<string | null>`max(${conversations.topscholarCpId})`,
    })
    .from(conversations)
    .where(and(...conds))
    .groupBy(sql`coalesce(${conversations.studentId}, ${conversations.id})`)
    .orderBy(desc(sql`max(${conversations.updatedAt})`))
    .limit(limit);

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId));
  const byCp = new Map(mappings.map((m) => [m.cpId, m]));

  return rows.map((r) => {
    const m = r.cpId ? byCp.get(r.cpId) : undefined;
    return {
      studentId: r.studentId,
      studentName: r.studentName,
      conversationCount: r.conversationCount,
      questionCount: r.questionCount,
      lastActive: r.lastActive,
      curriculumLabel: m?.label || buildLabel(m?.board, m?.medium, m?.grade) || (r.cpId ? 'Unmapped curriculum' : ''),
      grade: m?.grade ?? null,
    };
  });
}

/**
 * Cursor-paginated student roster (newest-active first). The client follows the
 * returned `nextCursor` until it is null, walking every student in the account
 * with no page numbers and no cap. Keyset pagination on the stable sort key
 * `(max(updatedAt), studentKey)` is robust under concurrent writes — a full walk
 * never silently drops or duplicates a student.
 *
 * `updatedAfter` enables incremental cron syncs: only students whose latest
 * activity is at/after that time are returned, and anything touched within the
 * last ~60s is withheld (freshness lag) so the cron can never race a live write.
 */
export async function getStudentRosterPage(
  businessAccountId: string,
  filters: AnalyticsFilters,
  opts: { search?: string | null; cursor?: PortalCursor | null; updatedAfter?: Date | null } = {},
): Promise<Cursored<StudentRosterRow>> {
  const empty: Cursored<StudentRosterRow> = { items: [], nextCursor: null };

  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return empty;

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);
  const search = (opts.search || '').trim();
  if (search) {
    conds.push(sql`(${conversations.studentName} ilike ${'%' + search + '%'} or ${conversations.studentId} ilike ${'%' + search + '%'})`);
  }

  // Keyset position + incremental filters apply to the per-student aggregate
  // sort key (max(updatedAt), studentKey), so they live in HAVING. The
  // timestamp is truncated to milliseconds because the JS Date the driver
  // returns (and thus the cursor) is millisecond-precision; comparing against
  // the raw microsecond column would silently skip rows whose sub-millisecond
  // part falls between the cursor value and the original row.
  const maxUpdated = sql`date_trunc('milliseconds', max(${conversations.updatedAt}))`;
  const studentKey = sql`coalesce(${conversations.studentId}, ${conversations.id})`;
  const having: SQL[] = [];
  if (opts.updatedAfter) {
    having.push(sql`${maxUpdated} >= ${opts.updatedAfter}`);
    having.push(sql`${maxUpdated} <= now() - make_interval(secs => ${PORTAL_FRESHNESS_LAG_SECONDS})`);
  }
  if (opts.cursor) {
    having.push(
      sql`(${maxUpdated} < ${opts.cursor.updatedAt} or (${maxUpdated} = ${opts.cursor.updatedAt} and ${studentKey} < ${opts.cursor.key}))`,
    );
  }

  const rows = await db
    .select({
      studentKey: sql<string>`coalesce(${conversations.studentId}, ${conversations.id})`,
      studentId: sql<string | null>`max(${conversations.studentId})`,
      studentName: sql<string | null>`max(${conversations.studentName})`,
      conversationCount: sql<number>`count(distinct ${conversations.id})::int`,
      questionCount: sql<number>`coalesce(sum((select count(*) from ${messages} m where m.conversation_id = ${conversations.id} and m.role = 'user')), 0)::int`,
      lastActive: sql<Date>`date_trunc('milliseconds', max(${conversations.updatedAt}))`,
      cpId: sql<string | null>`max(${conversations.topscholarCpId})`,
    })
    .from(conversations)
    .where(and(...conds))
    .groupBy(sql`coalesce(${conversations.studentId}, ${conversations.id})`)
    .having(having.length ? and(...having) : sql`true`)
    .orderBy(desc(maxUpdated), desc(studentKey))
    .limit(PORTAL_CHUNK_SIZE + 1);

  const hasMore = rows.length > PORTAL_CHUNK_SIZE;
  const pageRows = hasMore ? rows.slice(0, PORTAL_CHUNK_SIZE) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodePortalCursor(last.lastActive, last.studentKey) : null;

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId));
  const byCp = new Map(mappings.map((m) => [m.cpId, m]));

  return {
    items: pageRows.map((r) => {
      const m = r.cpId ? byCp.get(r.cpId) : undefined;
      return {
        studentId: r.studentId,
        studentName: r.studentName,
        conversationCount: r.conversationCount,
        questionCount: r.questionCount,
        lastActive: r.lastActive,
        curriculumLabel: m?.label || buildLabel(m?.board, m?.medium, m?.grade) || (r.cpId ? 'Unmapped curriculum' : ''),
        grade: m?.grade ?? null,
      };
    }),
    nextCursor,
  };
}

export interface StudentReport {
  studentId: string;
  studentName: string | null;
  curriculumLabel: string;
  board: string | null;
  medium: string | null;
  grade: string | null;
  stats: {
    conversationCount: number;
    questionCount: number;
    firstActive: Date | null;
    lastActive: Date | null;
  };
  sentiment: { positive: number; neutral: number; confused: number; unlabeled: number };
  subjects: { label: string; questions: number }[];
  questionHistory: { text: string; createdAt: Date; conversationId: string; sentiment: string | null }[];
}

/**
 * Single-student report. `studentId` MUST be a concrete student id; this never
 * falls back to conversation id, so a request without a student id returns null
 * (parent reports need a real student). Always scoped to the business account.
 *
 * Scope is enforced like every other aggregation: a supplied board/medium/grade/
 * subject scope that matches no package fails closed (returns null). `opts.cpIds`
 * is an additional hard restriction — the parent-facing report passes the launch
 * token's own cp_id so a token can only ever read its own student's curriculum
 * activity even if a studentId were to collide across packs.
 */
export async function getStudentReport(
  businessAccountId: string,
  studentId: string,
  filters: AnalyticsFilters = {},
  opts: { cpIds?: string[] } = {},
): Promise<StudentReport | null> {
  const sid = (studentId || '').trim();
  if (!sid) return null;

  // Combine scope-derived cp_ids with any explicit cp_id restriction (token).
  // Any constraint that resolves to an empty set => fail closed.
  const constraints: string[][] = [];
  const scopeCpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (scopeCpIds !== null) constraints.push(scopeCpIds);
  if (opts.cpIds) constraints.push(opts.cpIds.filter(Boolean));

  let effectiveCpIds: string[] | null = null;
  if (constraints.length > 0) {
    effectiveCpIds = Array.from(
      new Set(constraints.reduce((acc, cur) => acc.filter((x) => cur.includes(x)))),
    );
    if (effectiveCpIds.length === 0) return null;
  }

  const conds: SQL[] = [
    eq(conversations.businessAccountId, businessAccountId),
    isNotNull(conversations.topscholarCpId),
    eq(conversations.awaitingVerification, false),
    sql`${conversations.isInternalTest} = 'false'`,
    eq(conversations.studentId, sid),
  ];
  if (effectiveCpIds) conds.push(inArray(conversations.topscholarCpId, effectiveCpIds));
  if (filters.from) conds.push(gte(conversations.createdAt, filters.from));
  if (filters.to) conds.push(lte(conversations.createdAt, filters.to));

  const convRows = await db
    .select({
      id: conversations.id,
      studentName: conversations.studentName,
      cpId: conversations.topscholarCpId,
      sentiment: conversations.sentiment,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
    })
    .from(conversations)
    .where(and(...conds))
    .orderBy(desc(conversations.updatedAt));

  if (convRows.length === 0) return null;

  const convIds = convRows.map((r) => r.id);

  const [qAgg] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.role, 'user'), inArray(messages.conversationId, convIds)));

  const history = await db
    .select({
      text: messages.content,
      createdAt: messages.createdAt,
      conversationId: messages.conversationId,
    })
    .from(messages)
    .where(and(eq(messages.role, 'user'), inArray(messages.conversationId, convIds)))
    .orderBy(desc(messages.createdAt))
    .limit(100);

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId));
  const byCp = new Map(mappings.map((m) => [m.cpId, m]));
  const sentimentByConv = new Map(convRows.map((r) => [r.id, r.sentiment]));

  // Aggregate by subject (cp) using per-conversation question counts.
  const qPerConv = await db
    .select({ conversationId: messages.conversationId, count: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.role, 'user'), inArray(messages.conversationId, convIds)))
    .groupBy(messages.conversationId);
  const qByConv = new Map(qPerConv.map((r) => [r.conversationId, r.count]));

  const subjects = new Map<string, number>();
  const sentiment = { positive: 0, neutral: 0, confused: 0, unlabeled: 0 };
  let firstActive: Date | null = null;
  let lastActive: Date | null = null;
  const primary = convRows[0];

  for (const r of convRows) {
    const m = r.cpId ? byCp.get(r.cpId) : undefined;
    const subject = (m?.cpName || m?.label || buildLabel(m?.board, m?.medium, m?.grade) || 'Unmapped').trim() || 'Unmapped';
    subjects.set(subject, (subjects.get(subject) || 0) + (qByConv.get(r.id) || 0));
    if (r.sentiment === 'positive') sentiment.positive++;
    else if (r.sentiment === 'neutral') sentiment.neutral++;
    else if (r.sentiment === 'confused') sentiment.confused++;
    else sentiment.unlabeled++;
    if (r.createdAt && (!firstActive || r.createdAt < firstActive)) firstActive = r.createdAt;
    if (r.updatedAt && (!lastActive || r.updatedAt > lastActive)) lastActive = r.updatedAt;
  }

  const pm = primary.cpId ? byCp.get(primary.cpId) : undefined;

  return {
    studentId: sid,
    studentName: primary.studentName,
    curriculumLabel: pm?.label || buildLabel(pm?.board, pm?.medium, pm?.grade) || 'Unmapped curriculum',
    board: pm?.board ?? null,
    medium: pm?.medium ?? null,
    grade: pm?.grade ?? null,
    stats: {
      conversationCount: convRows.length,
      questionCount: qAgg?.count ?? 0,
      firstActive,
      lastActive,
    },
    sentiment,
    subjects: Array.from(subjects.entries())
      .map(([label, questions]) => ({ label, questions }))
      .sort((a, b) => b.questions - a.questions),
    questionHistory: history.map((h) => ({
      text: (h.text || '').slice(0, 500),
      createdAt: h.createdAt,
      conversationId: h.conversationId,
      sentiment: sentimentByConv.get(h.conversationId) ?? null,
    })),
  };
}

export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface StudentConversationRow {
  conversationId: string;
  title: string;
  cpId: string | null;
  curriculumLabel: string;
  sentiment: string | null;
  messageCount: number;
  questionCount: number;
  startedAt: Date | null;
  lastActive: Date | null;
}

/**
 * Cursor-paginated list of one student's past conversations, newest first.
 * Hard-scoped to the business account AND the supplied studentId (never falls
 * back to conversation id). A supplied board/medium/grade/subject scope that
 * matches no package fails closed (returns an empty page).
 *
 * The client follows `nextCursor` until it is null to retrieve every
 * conversation. Keyset pagination on `(updatedAt, id)` is stable under
 * concurrent writes. `updatedAfter` enables incremental syncs with the same
 * ~60s freshness lag as the roster.
 */
export async function getStudentConversations(
  businessAccountId: string,
  studentId: string,
  filters: AnalyticsFilters = {},
  opts: { cursor?: PortalCursor | null; updatedAfter?: Date | null } = {},
): Promise<Cursored<StudentConversationRow>> {
  const sid = (studentId || '').trim();
  const empty: Cursored<StudentConversationRow> = { items: [], nextCursor: null };
  if (!sid) return empty;

  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return empty;

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);
  conds.push(eq(conversations.studentId, sid));
  // Truncate to milliseconds so the keyset comparison matches the
  // millisecond-precision JS Date carried in the cursor (the raw column is
  // microsecond-precision; comparing against it would silently skip rows).
  const sortTs = sql`date_trunc('milliseconds', ${conversations.updatedAt})`;
  if (opts.updatedAfter) {
    conds.push(sql`${sortTs} >= ${opts.updatedAfter}`);
    conds.push(sql`${sortTs} <= now() - make_interval(secs => ${PORTAL_FRESHNESS_LAG_SECONDS})`);
  }
  if (opts.cursor) {
    conds.push(
      sql`(${sortTs} < ${opts.cursor.updatedAt} or (${sortTs} = ${opts.cursor.updatedAt} and ${conversations.id} < ${opts.cursor.key}))`,
    );
  }

  const fetched = await db
    .select({
      id: conversations.id,
      title: conversations.title,
      cpId: conversations.topscholarCpId,
      sentiment: conversations.sentiment,
      startedAt: conversations.createdAt,
      lastActive: sql<Date>`date_trunc('milliseconds', ${conversations.updatedAt})`,
    })
    .from(conversations)
    .where(and(...conds))
    .orderBy(desc(sortTs), desc(conversations.id))
    .limit(PORTAL_CHUNK_SIZE + 1);

  const hasMore = fetched.length > PORTAL_CHUNK_SIZE;
  const rows = hasMore ? fetched.slice(0, PORTAL_CHUNK_SIZE) : fetched;
  const lastRow = rows[rows.length - 1];
  const nextCursor = hasMore && lastRow && lastRow.lastActive ? encodePortalCursor(lastRow.lastActive, lastRow.id) : null;

  if (rows.length === 0) return empty;

  const convIds = rows.map((r) => r.id);
  const counts = await db
    .select({
      conversationId: messages.conversationId,
      messageCount: sql<number>`count(*)::int`,
      questionCount: sql<number>`count(*) filter (where ${messages.role} = 'user')::int`,
    })
    .from(messages)
    .where(inArray(messages.conversationId, convIds))
    .groupBy(messages.conversationId);
  const byConv = new Map(counts.map((c) => [c.conversationId, c]));

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId));
  const byCp = new Map(mappings.map((m) => [m.cpId, m]));

  return {
    items: rows.map((r) => {
      const m = r.cpId ? byCp.get(r.cpId) : undefined;
      const c = byConv.get(r.id);
      return {
        conversationId: r.id,
        title: r.title,
        cpId: r.cpId,
        curriculumLabel: m?.label || buildLabel(m?.board, m?.medium, m?.grade) || (r.cpId ? 'Unmapped curriculum' : ''),
        sentiment: r.sentiment,
        messageCount: c?.messageCount ?? 0,
        questionCount: c?.questionCount ?? 0,
        startedAt: r.startedAt,
        lastActive: r.lastActive,
      };
    }),
    nextCursor,
  };
}

export interface ConversationTranscript {
  conversationId: string;
  studentId: string | null;
  studentName: string | null;
  cpId: string | null;
  curriculumLabel: string;
  sentiment: string | null;
  title: string;
  startedAt: Date | null;
  lastActive: Date | null;
  messages: { role: string; content: string; imageUrl: string | null; at: Date }[];
}

/**
 * Full transcript of a single conversation, in chronological order. Hard-scoped
 * to the business account AND the supplied studentId AND conversationId, so a
 * caller can only ever read a conversation that genuinely belongs to that
 * student under that account. Returns null on any miss (fail closed).
 */
export async function getConversationTranscript(
  businessAccountId: string,
  studentId: string,
  conversationId: string,
  filters: AnalyticsFilters = {},
): Promise<ConversationTranscript | null> {
  const sid = (studentId || '').trim();
  const cid = (conversationId || '').trim();
  if (!sid || !cid) return null;

  const cpIds = await resolveScopeCpIds(businessAccountId, filters.scope);
  if (cpIds && cpIds.length === 0) return null;

  const conds = baseConversationConditions(businessAccountId, cpIds, filters);
  conds.push(eq(conversations.studentId, sid));
  conds.push(eq(conversations.id, cid));

  const [conv] = await db
    .select({
      id: conversations.id,
      title: conversations.title,
      studentName: conversations.studentName,
      cpId: conversations.topscholarCpId,
      sentiment: conversations.sentiment,
      startedAt: conversations.createdAt,
      lastActive: conversations.updatedAt,
    })
    .from(conversations)
    .where(and(...conds));
  if (!conv) return null;

  const msgs = await db
    .select({
      role: messages.role,
      content: messages.content,
      imageUrl: messages.imageUrl,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(eq(messages.conversationId, cid))
    .orderBy(asc(messages.createdAt));

  const mappings = await db
    .select()
    .from(topscholarCpMappings)
    .where(eq(topscholarCpMappings.businessAccountId, businessAccountId));
  const m = conv.cpId ? new Map(mappings.map((x) => [x.cpId, x])).get(conv.cpId) : undefined;

  return {
    conversationId: conv.id,
    studentId: sid,
    studentName: conv.studentName,
    cpId: conv.cpId,
    curriculumLabel: m?.label || buildLabel(m?.board, m?.medium, m?.grade) || (conv.cpId ? 'Unmapped curriculum' : ''),
    sentiment: conv.sentiment,
    title: conv.title,
    startedAt: conv.startedAt,
    lastActive: conv.lastActive,
    messages: msgs.map((x) => ({
      role: x.role,
      content: x.content,
      imageUrl: x.imageUrl ?? null,
      at: x.createdAt,
    })),
  };
}
