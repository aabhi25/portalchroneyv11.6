import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Redirect } from "wouter";
import type { MeResponseDto } from "@shared/dto";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Users,
  MessageSquare,
  HelpCircle,
  TrendingUp,
  Loader2,
  Smile,
  Meh,
  Frown,
  RotateCcw,
  ChevronRight,
} from "lucide-react";
import {
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import { format, subDays, startOfDay, formatDistanceToNow } from "date-fns";

// ---- API response shapes (mirror server/services/topscholar/analyticsService.ts) ----
interface Overview {
  totalStudents: number;
  activeStudents: number;
  totalConversations: number;
  totalQuestions: number;
  avgQuestionsPerStudent: number;
  sentiment: { positive: number; neutral: number; confused: number; unlabeled: number };
}
interface TopQuestions {
  topics: { label: string; count: number }[];
  subtopics: { label: string; count: number }[];
  questions: { text: string; count: number }[];
}
interface Curriculum {
  bySubject: { label: string; conversations: number; questions: number }[];
  byGrade: { label: string; conversations: number; questions: number }[];
  byTopic: { label: string; count: number }[];
}
interface TrendPoint {
  bucket: string;
  conversations: number;
  questions: number;
}
interface StudentRow {
  studentId: string | null;
  studentName: string | null;
  conversationCount: number;
  questionCount: number;
  lastActive: string | null;
  curriculumLabel: string;
  grade: string | null;
}
interface StudentReport {
  studentId: string;
  studentName: string | null;
  curriculumLabel: string;
  board: string | null;
  medium: string | null;
  grade: string | null;
  stats: { conversationCount: number; questionCount: number; firstActive: string | null; lastActive: string | null };
  sentiment: { positive: number; neutral: number; confused: number; unlabeled: number };
  subjects: { label: string; questions: number }[];
  questionHistory: { text: string; createdAt: string; conversationId: string; sentiment: string | null }[];
}
interface SubjectOption {
  name: string;
  cpCount: number;
}
interface ScopeOption {
  board: string;
  medium: string;
  grade: string;
  label: string;
  cpCount: number;
  subjects: SubjectOption[];
}

const ALL = "__all__";
const RANGES: { label: string; days: number | null }[] = [
  { label: "Last 7 days", days: 7 },
  { label: "Last 30 days", days: 30 },
  { label: "Last 90 days", days: 90 },
  { label: "All time", days: null },
];

function buildQs(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) qs.set(k, v);
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

const COLORS = ["#6366f1", "#06b6d4", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899"];

function KpiCard({ icon: Icon, label, value, sub }: { icon: any; label: string; value: string | number; sub?: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 flex items-center justify-center text-white shrink-0">
            <Icon className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="text-2xl font-bold leading-tight" data-testid={`kpi-${label.toLowerCase().replace(/\s+/g, "-")}`}>{value}</div>
            <div className="text-xs text-muted-foreground truncate">{label}</div>
            {sub && <div className="text-[11px] text-muted-foreground/80 truncate">{sub}</div>}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export default function TopScholarAnalytics() {
  const [rangeDays, setRangeDays] = useState<number | null>(30);
  const [board, setBoard] = useState("");
  const [medium, setMedium] = useState("");
  const [grade, setGrade] = useState("");
  const [subject, setSubject] = useState("");
  const [bucket, setBucket] = useState<"day" | "week">("day");
  const [search, setSearch] = useState("");
  const [openStudentId, setOpenStudentId] = useState<string | null>(null);

  const { data: me, isLoading: meLoading } = useQuery<MeResponseDto>({ queryKey: ["/api/auth/me"] });
  const isTopscholar = me?.businessAccount?.isTopscholar === true;

  const { data: options } = useQuery<ScopeOption[]>({
    queryKey: ["/api/topscholar/scope-options"],
    enabled: isTopscholar,
  });
  const opts = options ?? [];
  const boards = useMemo(() => Array.from(new Set(opts.map((o) => o.board).filter(Boolean))).sort(), [opts]);
  const mediums = useMemo(
    () => Array.from(new Set(opts.filter((o) => !board || o.board === board).map((o) => o.medium).filter(Boolean))).sort(),
    [opts, board],
  );
  const grades = useMemo(
    () =>
      Array.from(
        new Set(
          opts
            .filter((o) => (!board || o.board === board) && (!medium || o.medium === medium))
            .map((o) => o.grade)
            .filter(Boolean),
        ),
      ).sort(),
    [opts, board, medium],
  );
  const selectedCombo = useMemo(
    () => (board && medium && grade ? opts.find((o) => o.board === board && o.medium === medium && o.grade === grade) ?? null : null),
    [opts, board, medium, grade],
  );
  const subjects = useMemo(() => selectedCombo?.subjects ?? [], [selectedCombo]);

  // Common query string for all analytics endpoints.
  // Stabilize `from` to day granularity so it does NOT change on every render —
  // otherwise each render produces a new query key, causing React Query to
  // refetch endlessly and the loading spinners to never resolve.
  const from = useMemo(
    () => (rangeDays ? startOfDay(subDays(new Date(), rangeDays)).toISOString() : undefined),
    [rangeDays],
  );
  const scopeQs = buildQs({ from, board: board || undefined, medium: medium || undefined, grade: grade || undefined, subject: subject || undefined });

  const overviewQ = useQuery<Overview>({ queryKey: [`/api/topscholar/analytics/overview${scopeQs}`], enabled: isTopscholar });
  const topQ = useQuery<TopQuestions>({ queryKey: [`/api/topscholar/analytics/top-questions${scopeQs}`], enabled: isTopscholar });
  const curriculumQ = useQuery<Curriculum>({ queryKey: [`/api/topscholar/analytics/curriculum${scopeQs}`], enabled: isTopscholar });
  const trendsQ = useQuery<TrendPoint[]>({
    queryKey: [`/api/topscholar/analytics/trends${buildQs({ from, board: board || undefined, medium: medium || undefined, grade: grade || undefined, subject: subject || undefined, bucket })}`],
    enabled: isTopscholar,
  });
  const studentsQ = useQuery<StudentRow[]>({
    queryKey: [`/api/topscholar/analytics/students${buildQs({ from, board: board || undefined, medium: medium || undefined, grade: grade || undefined, subject: subject || undefined, q: search || undefined })}`],
    enabled: isTopscholar,
  });
  const reportQ = useQuery<StudentReport>({
    queryKey: [`/api/topscholar/analytics/students/${openStudentId}${buildQs({ from })}`],
    enabled: isTopscholar && !!openStudentId,
  });

  const handleBoard = (v: string) => { setBoard(v === ALL ? "" : v); setMedium(""); setGrade(""); setSubject(""); };
  const handleMedium = (v: string) => { setMedium(v === ALL ? "" : v); setGrade(""); setSubject(""); };
  const handleGrade = (v: string) => { setGrade(v === ALL ? "" : v); setSubject(""); };
  const handleSubject = (v: string) => { setSubject(v === ALL ? "" : v); };
  const resetFilters = () => { setBoard(""); setMedium(""); setGrade(""); setSubject(""); setRangeDays(30); };

  if (meLoading) {
    return (
      <div className="p-6 flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading…
      </div>
    );
  }
  if (!isTopscholar) return <Redirect to="/" />;

  const ov = overviewQ.data;
  const sentimentTotal = ov ? ov.sentiment.positive + ov.sentiment.neutral + ov.sentiment.confused : 0;

  return (
    <div className="p-4 md:p-6 space-y-6 max-w-7xl mx-auto" data-testid="page-topscholar-analytics">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Student Analytics</h1>
        <p className="text-sm text-muted-foreground">Learning activity, engagement and confusion signals across your curriculum.</p>
      </div>

      {/* Filters */}
      <Card>
        <CardContent className="p-4 flex flex-wrap items-end gap-3">
          <FilterSelect label="Range" value={String(rangeDays ?? "all")} onChange={(v) => setRangeDays(v === "all" ? null : Number(v))} options={RANGES.map((r) => ({ value: String(r.days ?? "all"), label: r.label }))} testId="filter-range" />
          <FilterSelect label="Board" value={board || ALL} onChange={handleBoard} options={[{ value: ALL, label: "All boards" }, ...boards.map((b) => ({ value: b, label: b }))]} testId="filter-board" />
          <FilterSelect label="Medium" value={medium || ALL} onChange={handleMedium} options={[{ value: ALL, label: "All mediums" }, ...mediums.map((m) => ({ value: m, label: m }))]} testId="filter-medium" />
          <FilterSelect label="Grade" value={grade || ALL} onChange={handleGrade} options={[{ value: ALL, label: "All grades" }, ...grades.map((g) => ({ value: g, label: g }))]} testId="filter-grade" />
          <FilterSelect label="Subject" value={subject || ALL} onChange={handleSubject} options={[{ value: ALL, label: "All subjects" }, ...subjects.map((s) => ({ value: s.name, label: s.name }))]} testId="filter-subject" />
          <Button variant="ghost" size="sm" onClick={resetFilters} data-testid="button-reset-filters">
            <RotateCcw className="w-4 h-4 mr-1" /> Reset
          </Button>
        </CardContent>
      </Card>

      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard icon={Users} label="Students" value={ov?.totalStudents ?? "—"} />
        <KpiCard icon={MessageSquare} label="Conversations" value={ov?.totalConversations ?? "—"} />
        <KpiCard icon={HelpCircle} label="Questions Asked" value={ov?.totalQuestions ?? "—"} />
        <KpiCard icon={TrendingUp} label="Avg Q / Student" value={ov?.avgQuestionsPerStudent ?? "—"} />
      </div>

      {/* Sentiment */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Sentiment &amp; Confusion</CardTitle>
          <CardDescription>How students felt during their tutoring sessions{ov && ov.sentiment.unlabeled > 0 ? ` · ${ov.sentiment.unlabeled} not yet classified` : ""}.</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-3 gap-4">
          <SentimentStat icon={Smile} color="text-emerald-600" label="Positive" value={ov?.sentiment.positive ?? 0} total={sentimentTotal} />
          <SentimentStat icon={Meh} color="text-amber-600" label="Neutral" value={ov?.sentiment.neutral ?? 0} total={sentimentTotal} />
          <SentimentStat icon={Frown} color="text-rose-600" label="Confused" value={ov?.sentiment.confused ?? 0} total={sentimentTotal} />
        </CardContent>
      </Card>

      {/* Trends */}
      <Card>
        <CardHeader className="pb-2 flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="text-base">Engagement Trend</CardTitle>
            <CardDescription>Conversations and questions over time.</CardDescription>
          </div>
          <Select value={bucket} onValueChange={(v) => setBucket(v as "day" | "week")}>
            <SelectTrigger className="w-28 h-8" data-testid="filter-bucket"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="day">Daily</SelectItem>
              <SelectItem value="week">Weekly</SelectItem>
            </SelectContent>
          </Select>
        </CardHeader>
        <CardContent className="h-64">
          {trendsQ.data && trendsQ.data.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={trendsQ.data} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eee" />
                <XAxis dataKey="bucket" tick={{ fontSize: 11 }} tickFormatter={(d) => format(new Date(d), "MMM d")} />
                <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                <Tooltip />
                <Legend />
                <Line type="monotone" dataKey="questions" name="Questions" stroke="#6366f1" strokeWidth={2} dot={false} />
                <Line type="monotone" dataKey="conversations" name="Conversations" stroke="#06b6d4" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <EmptyState loading={trendsQ.isLoading} />
          )}
        </CardContent>
      </Card>

      {/* Curriculum breakdown */}
      <div className="grid md:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Activity by Subject</CardTitle></CardHeader>
          <CardContent className="h-64">
            {curriculumQ.data && curriculumQ.data.bySubject.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={curriculumQ.data.bySubject.slice(0, 8)} layout="vertical" margin={{ top: 4, right: 12, left: 8, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#eee" horizontal={false} />
                  <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
                  <YAxis type="category" dataKey="label" tick={{ fontSize: 11 }} width={110} />
                  <Tooltip />
                  <Bar dataKey="questions" name="Questions" fill="#6366f1" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <EmptyState loading={curriculumQ.isLoading} />
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Activity by Grade</CardTitle></CardHeader>
          <CardContent className="h-64">
            {curriculumQ.data && curriculumQ.data.byGrade.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={curriculumQ.data.byGrade.slice(0, 10)} margin={{ top: 4, right: 12, left: -16, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#eee" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                  <Tooltip />
                  <Bar dataKey="questions" name="Questions" fill="#06b6d4" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <EmptyState loading={curriculumQ.isLoading} />
            )}
          </CardContent>
        </Card>
      </div>

      {/* Top questions / topics */}
      <div className="grid md:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Top Topics</CardTitle></CardHeader>
          <CardContent>
            <RankedList items={(topQ.data?.topics ?? []).map((t) => ({ label: t.label, count: t.count }))} loading={topQ.isLoading} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Most-Asked Questions</CardTitle></CardHeader>
          <CardContent>
            <RankedList items={(topQ.data?.questions ?? []).map((q) => ({ label: q.text, count: q.count }))} loading={topQ.isLoading} mono />
          </CardContent>
        </Card>
      </div>

      {/* Student roster */}
      <Card>
        <CardHeader className="pb-2 flex-row items-center justify-between space-y-0 gap-3">
          <div>
            <CardTitle className="text-base">Students</CardTitle>
            <CardDescription>Click a student to view their detailed report.</CardDescription>
          </div>
          <Input placeholder="Search students…" value={search} onChange={(e) => setSearch(e.target.value)} className="w-48 h-8" data-testid="input-student-search" />
        </CardHeader>
        <CardContent className="p-0">
          {studentsQ.isLoading ? (
            <EmptyState loading />
          ) : (studentsQ.data ?? []).length === 0 ? (
            <div className="p-6 text-sm text-muted-foreground text-center">No students match the current filters.</div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Student</TableHead>
                    <TableHead>Curriculum</TableHead>
                    <TableHead className="text-right">Conversations</TableHead>
                    <TableHead className="text-right">Questions</TableHead>
                    <TableHead>Last active</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(studentsQ.data ?? []).map((s, i) => {
                    const clickable = !!s.studentId;
                    return (
                      <TableRow
                        key={s.studentId ?? i}
                        className={clickable ? "cursor-pointer" : ""}
                        onClick={() => clickable && setOpenStudentId(s.studentId)}
                        data-testid={`row-student-${i}`}
                      >
                        <TableCell className="font-medium">{s.studentName || "Anonymous"}</TableCell>
                        <TableCell className="text-muted-foreground">{s.curriculumLabel || "—"}</TableCell>
                        <TableCell className="text-right">{s.conversationCount}</TableCell>
                        <TableCell className="text-right">{s.questionCount}</TableCell>
                        <TableCell className="text-muted-foreground">{s.lastActive ? formatDistanceToNow(new Date(s.lastActive), { addSuffix: true }) : "—"}</TableCell>
                        <TableCell>{clickable && <ChevronRight className="w-4 h-4 text-muted-foreground" />}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Student drill-down */}
      <Dialog open={!!openStudentId} onOpenChange={(o) => !o && setOpenStudentId(null)}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto" data-testid="dialog-student-report">
          <DialogHeader>
            <DialogTitle>{reportQ.data?.studentName || "Student report"}</DialogTitle>
            <DialogDescription>{reportQ.data?.curriculumLabel}</DialogDescription>
          </DialogHeader>
          {reportQ.isLoading ? (
            <EmptyState loading />
          ) : reportQ.data ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <MiniStat label="Conversations" value={reportQ.data.stats.conversationCount} />
                <MiniStat label="Questions" value={reportQ.data.stats.questionCount} />
                <MiniStat label="First active" value={reportQ.data.stats.firstActive ? format(new Date(reportQ.data.stats.firstActive), "MMM d") : "—"} />
                <MiniStat label="Last active" value={reportQ.data.stats.lastActive ? format(new Date(reportQ.data.stats.lastActive), "MMM d") : "—"} />
              </div>

              <div className="flex flex-wrap gap-2">
                {reportQ.data.subjects.map((s) => (
                  <Badge key={s.label} variant="secondary">{s.label}: {s.questions}</Badge>
                ))}
              </div>

              <div className="flex gap-2 text-xs">
                <span className="flex items-center gap-1 text-emerald-600"><Smile className="w-3.5 h-3.5" /> {reportQ.data.sentiment.positive}</span>
                <span className="flex items-center gap-1 text-amber-600"><Meh className="w-3.5 h-3.5" /> {reportQ.data.sentiment.neutral}</span>
                <span className="flex items-center gap-1 text-rose-600"><Frown className="w-3.5 h-3.5" /> {reportQ.data.sentiment.confused}</span>
              </div>

              <div>
                <div className="text-sm font-medium mb-2">Recent questions</div>
                <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                  {reportQ.data.questionHistory.length === 0 ? (
                    <div className="text-sm text-muted-foreground">No questions recorded.</div>
                  ) : (
                    reportQ.data.questionHistory.map((q, i) => (
                      <div key={i} className="text-sm border rounded-md px-3 py-2">
                        <div className="text-foreground">{q.text}</div>
                        <div className="text-[11px] text-muted-foreground mt-0.5">
                          {format(new Date(q.createdAt), "MMM d, h:mm a")}
                          {q.sentiment ? ` · ${q.sentiment}` : ""}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">No activity found for this student.</div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function FilterSelect({ label, value, onChange, options, testId }: { label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; testId: string }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-[11px] font-medium text-muted-foreground">{label}</label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="w-36 h-9" data-testid={testId}><SelectValue /></SelectTrigger>
        <SelectContent>
          {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

function SentimentStat({ icon: Icon, color, label, value, total }: { icon: any; color: string; label: string; value: number; total: number }) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="flex flex-col items-center text-center gap-1">
      <Icon className={`w-7 h-7 ${color}`} />
      <div className="text-xl font-bold">{value}</div>
      <div className="text-xs text-muted-foreground">{label} · {pct}%</div>
    </div>
  );
}

function MiniStat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="border rounded-md px-3 py-2">
      <div className="text-lg font-bold leading-tight">{value}</div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
    </div>
  );
}

function RankedList({ items, loading, mono }: { items: { label: string; count: number }[]; loading?: boolean; mono?: boolean }) {
  if (loading) return <EmptyState loading />;
  if (items.length === 0) return <div className="text-sm text-muted-foreground py-4 text-center">No data yet.</div>;
  const max = Math.max(...items.map((i) => i.count), 1);
  return (
    <div className="space-y-2">
      {items.map((it, i) => (
        <div key={i} className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className={`truncate ${mono ? "" : "font-medium"}`} title={it.label}>{it.label}</span>
            <span className="text-muted-foreground shrink-0">{it.count}</span>
          </div>
          <div className="h-1.5 rounded-full bg-muted overflow-hidden">
            <div className="h-full rounded-full" style={{ width: `${(it.count / max) * 100}%`, backgroundColor: COLORS[i % COLORS.length] }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyState({ loading }: { loading?: boolean }) {
  return (
    <div className="h-full flex items-center justify-center text-sm text-muted-foreground py-8">
      {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : "No data for the selected filters."}
    </div>
  );
}
