import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Redirect } from "wouter";
import type { MeResponseDto } from "@shared/dto";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  GraduationCap,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Copy,
  Check,
  RotateCcw,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";

// One distinct board/medium/grade combination the admin has configured, plus how
// many content packs (cp_ids) it resolves to. Sourced from the TopScholar-guarded
// /api/topscholar/scope-options endpoint.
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

// Production widget host (matches the snippet shown on the Widget settings page).
const WIDGET_DOMAIN = "https://portal.aichroney.com";

export default function TopScholarWidgetTester() {
  const { toast } = useToast();
  const [board, setBoard] = useState<string>("");
  const [medium, setMedium] = useState<string>("");
  const [grade, setGrade] = useState<string>("");
  const [subject, setSubject] = useState<string>("");
  const [chapter, setChapter] = useState<string>("");
  const [copied, setCopied] = useState(false);

  const { data: me, isLoading: meLoading } = useQuery<MeResponseDto>({
    queryKey: ["/api/auth/me"],
  });

  const isTopscholar = me?.businessAccount?.isTopscholar === true;
  const businessAccountId = me?.businessAccount?.id ?? "";

  const { data: options, isLoading, isError } = useQuery<ScopeOption[]>({
    queryKey: ["/api/topscholar/scope-options"],
    enabled: isTopscholar,
  });

  const opts = options ?? [];

  // Chapters available for the chosen board/medium/grade/subject. Sourced from the
  // store-agnostic /api/topscholar/scope-chapters endpoint and only fetched once a
  // full subject scope is selected (chapter cascades from subject).
  const baseScopeSelected = !!(board && medium && grade && subject);
  const { data: chapterData, isLoading: chaptersLoading } = useQuery<{ chapters: string[] }>({
    queryKey: ["/api/topscholar/scope-chapters", board, medium, grade, subject],
    queryFn: async () => {
      const params = new URLSearchParams({ board, medium, grade, subject });
      const res = await fetch(`/api/topscholar/scope-chapters?${params.toString()}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load chapters");
      return res.json();
    },
    enabled: isTopscholar && baseScopeSelected,
  });
  const chapters = useMemo(() => chapterData?.chapters ?? [], [chapterData]);

  // Cascading dropdown vocabularies. Each level narrows to combos consistent with
  // the selections above it, so the admin can only build combos that actually exist.
  const boards = useMemo(
    () => Array.from(new Set(opts.map((o) => o.board).filter(Boolean))).sort(),
    [opts],
  );
  const mediums = useMemo(
    () =>
      Array.from(
        new Set(
          opts
            .filter((o) => !board || o.board === board)
            .map((o) => o.medium)
            .filter(Boolean),
        ),
      ).sort(),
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

  // The exact combo (if any) the current full selection maps to.
  const selectedCombo = useMemo(() => {
    if (!board || !medium || !grade) return null;
    return (
      opts.find((o) => o.board === board && o.medium === medium && o.grade === grade) ?? null
    );
  }, [opts, board, medium, grade]);

  // Subjects available for the chosen board/medium/grade. Subject is REQUIRED — a
  // specific subject must be picked before the preview and embed snippet appear.
  const subjects = useMemo(() => selectedCombo?.subjects ?? [], [selectedCombo]);

  // Board + medium + grade chosen — enough to populate the subject dropdown.
  const hasBaseSelection = !!(board && medium && grade);
  // A complete, embeddable selection requires a subject AND a chapter (both
  // mandatory in the tester) so answers are scoped down to a single chapter.
  const hasFullSelection = hasBaseSelection && !!subject && !!chapter;

  // Match count for the selected subject's content pack.
  const selectedSubject = useMemo(
    () => (subject ? subjects.find((s) => s.name === subject) ?? null : null),
    [subjects, subject],
  );
  const matchCount = selectedSubject?.cpCount ?? 0;

  // Force the preview iframe to fully reload whenever the scope changes.
  const previewKey = `${board}|${medium}|${grade}|${subject}|${chapter}`;
  const previewUrl = hasFullSelection
    ? `/embed/chat?businessAccountId=${encodeURIComponent(
        businessAccountId,
      )}&board=${encodeURIComponent(board)}&medium=${encodeURIComponent(
        medium,
      )}&grade=${encodeURIComponent(grade)}&subject=${encodeURIComponent(
        subject,
      )}&chapter=${encodeURIComponent(chapter)}`
    : "";

  // Exact subject-scoped embed snippet for the current selection (real values, not
  // placeholders) so the admin can hand the right attributes to the client portal.
  // data-business-id is required by widget-loader.js; the scope attributes narrow
  // answers to this student's grade and chosen subject (all required).
  const embedSnippet = hasFullSelection
    ? `<!-- AI Chroney Widget (subject-scoped) -->
<!-- data-student-id + data-name attribute chats to the student (history across -->
<!-- devices, per-student reports). Have your portal fill these for each student. -->
<script src="${WIDGET_DOMAIN}/widget-loader.js" data-business-id="${businessAccountId}"
        data-board="${board}"
        data-medium="${medium}"
        data-grade="${grade}"
        data-subject="${subject}"
        data-chapter="${chapter}"
        data-student-id="{{ student.id }}"
        data-name="{{ student.name }}"></script>`
    : "";

  const handleBoardChange = (v: string) => {
    setBoard(v);
    setMedium("");
    setGrade("");
    setSubject("");
    setChapter("");
  };
  const handleMediumChange = (v: string) => {
    setMedium(v);
    setGrade("");
    setSubject("");
    setChapter("");
  };
  const handleGradeChange = (v: string) => {
    setGrade(v);
    setSubject("");
    setChapter("");
  };
  const handleSubjectChange = (v: string) => {
    setSubject(v);
    setChapter("");
  };
  const handleChapterChange = (v: string) => {
    setChapter(v);
  };

  const handleReset = () => {
    setBoard("");
    setMedium("");
    setGrade("");
    setSubject("");
    setChapter("");
  };

  const handleCopy = async () => {
    if (!embedSnippet) return;
    try {
      await navigator.clipboard.writeText(embedSnippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast({ title: "Embed snippet copied" });
    } catch {
      toast({ title: "Couldn't copy to clipboard", variant: "destructive" });
    }
  };

  // Client hard-gate: this page is TopScholar-only. Until /api/auth/me resolves
  // we wait; once resolved, any non-TopScholar account is redirected away so the
  // page is never directly reachable by URL for other tenants.
  if (meLoading) {
    return (
      <div className="p-6 flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading…
      </div>
    );
  }
  if (!isTopscholar) {
    return <Redirect to="/" />;
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-pink-500 to-rose-600 flex items-center justify-center">
          <GraduationCap className="w-5 h-5 text-white" />
        </div>
        <div>
          <h1 className="text-2xl font-bold" data-testid="text-tester-title">
            Widget Tester
          </h1>
          <p className="text-sm text-muted-foreground">
            Pick a board, medium, grade, subject, and chapter to chat with the chapter-scoped
            widget exactly as a student would. Confirm answers stay within the selected scope.
          </p>
        </div>
      </div>

      <div className="space-y-6">
        {/* Top: curriculum scope (full width) */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Curriculum scope</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {isLoading ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading curriculum mappings…
              </div>
            ) : isError ? (
              <div className="flex items-center gap-2 text-sm text-destructive">
                <AlertTriangle className="w-4 h-4" /> Failed to load curriculum mappings.
              </div>
            ) : opts.length === 0 ? (
              <div className="flex items-start gap-2 text-sm text-muted-foreground">
                <AlertTriangle className="w-4 h-4 mt-0.5" />
                <span>
                  No curriculum mappings configured yet. Sync content and map board/medium/grade
                  on the Ext. Content page first.
                </span>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
                  <div className="space-y-2">
                    <label className="text-sm font-medium">Board</label>
                    <Select value={board} onValueChange={handleBoardChange}>
                      <SelectTrigger data-testid="select-board">
                        <SelectValue placeholder="Select a board" />
                      </SelectTrigger>
                      <SelectContent>
                        {boards.map((b) => (
                          <SelectItem key={b} value={b}>
                            {b}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <label className="text-sm font-medium">Medium</label>
                    <Select value={medium} onValueChange={handleMediumChange} disabled={!board}>
                      <SelectTrigger data-testid="select-medium">
                        <SelectValue placeholder="Select a medium" />
                      </SelectTrigger>
                      <SelectContent>
                        {mediums.map((m) => (
                          <SelectItem key={m} value={m}>
                            {m}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <label className="text-sm font-medium">Grade</label>
                    <Select value={grade} onValueChange={handleGradeChange} disabled={!board || !medium}>
                      <SelectTrigger data-testid="select-grade">
                        <SelectValue placeholder="Select a grade" />
                      </SelectTrigger>
                      <SelectContent>
                        {grades.map((g) => (
                          <SelectItem key={g} value={g}>
                            {g}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <label className="text-sm font-medium">
                      Subject{" "}
                      <span className="text-xs font-normal text-muted-foreground">(required)</span>
                    </label>
                    <Select
                      value={subject}
                      onValueChange={handleSubjectChange}
                      disabled={!hasBaseSelection || subjects.length === 0}
                    >
                      <SelectTrigger data-testid="select-subject">
                        <SelectValue
                          placeholder={
                            hasBaseSelection && subjects.length === 0
                              ? "No subjects available"
                              : "Select a subject"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {subjects.map((s) => (
                          <SelectItem key={s.name} value={s.name}>
                            {s.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <label className="text-sm font-medium">
                      Chapter{" "}
                      <span className="text-xs font-normal text-muted-foreground">(required)</span>
                    </label>
                    <Select
                      value={chapter}
                      onValueChange={handleChapterChange}
                      disabled={!baseScopeSelected || chaptersLoading || chapters.length === 0}
                    >
                      <SelectTrigger data-testid="select-chapter">
                        <SelectValue
                          placeholder={
                            !baseScopeSelected
                              ? "Select a subject first"
                              : chaptersLoading
                                ? "Loading chapters…"
                                : chapters.length === 0
                                  ? "No chapters available"
                                  : "Select a chapter"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {chapters.map((c) => (
                          <SelectItem key={c} value={c}>
                            {c}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {hasFullSelection && (
                  <div className="flex items-center justify-between pt-2">
                    {matchCount > 0 ? (
                      <Badge
                        variant="secondary"
                        className="bg-green-100 text-green-800 hover:bg-green-100 gap-1"
                        data-testid="badge-match-count"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {matchCount} content pack{matchCount === 1 ? "" : "s"} matched
                      </Badge>
                    ) : (
                      <Badge
                        variant="secondary"
                        className="bg-amber-100 text-amber-800 hover:bg-amber-100 gap-1"
                        data-testid="badge-match-count"
                      >
                        <AlertTriangle className="w-3.5 h-3.5" />
                        No match — bot will refuse
                      </Badge>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={handleReset}
                      data-testid="button-reset"
                    >
                      <RotateCcw className="w-3.5 h-3.5 mr-1" /> Reset
                    </Button>
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* Middle: live preview (full width) */}
        <Card className="flex flex-col">
          <CardHeader>
            <CardTitle className="text-base">Live preview</CardTitle>
          </CardHeader>
          <CardContent className="flex-1">
            {hasFullSelection ? (
              <div className="h-[720px] w-full rounded-lg overflow-hidden border bg-background">
                <iframe
                  key={previewKey}
                  src={previewUrl}
                  title="Grade-scoped widget preview"
                  className="w-full h-full"
                  data-testid="iframe-widget-preview"
                />
              </div>
            ) : (
              <div className="h-[720px] w-full rounded-lg border border-dashed flex items-center justify-center text-sm text-muted-foreground text-center px-6">
                Select a board, medium, grade, subject, and chapter to load the live widget preview.
              </div>
            )}
          </CardContent>
        </Card>

        {/* Bottom: embed snippet (full width) */}
        {hasFullSelection && (
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0">
              <CardTitle className="text-base">Embed snippet</CardTitle>
              <Button
                variant="outline"
                size="sm"
                onClick={handleCopy}
                data-testid="button-copy-snippet"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 mr-1" /> Copied
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 mr-1" /> Copy
                  </>
                )}
              </Button>
            </CardHeader>
            <CardContent>
              <pre
                className="text-xs bg-muted rounded-lg p-3 overflow-x-auto whitespace-pre-wrap break-all"
                data-testid="text-embed-snippet"
              >
                {embedSnippet}
              </pre>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
