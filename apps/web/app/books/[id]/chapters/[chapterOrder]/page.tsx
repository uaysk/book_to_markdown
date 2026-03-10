'use client';

import { useEffect, useMemo, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ChevronDown, ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { getAccessToken } from '@/lib/auth';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { MarkdownRenderer } from '@/app/components/markdown-renderer';
import { NavButton, useSafeNavigate } from '@/app/components/nav-button';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Separator, cn } from '@book2md/ui';

type Chapter = {
  id: string;
  chapterOrder: number;
  chapterType?: 'FRONT_MATTER' | 'BODY';
  title: string;
  hasContent?: boolean;
  markdown: string;
  markdownKey: string;
};

type ChapterPage = {
  id: string;
  pageOrder: number;
  sourcePath: string;
  imageKey?: string | null;
  markdownKey?: string | null;
  markdown: string;
};

type ChapterDetail = {
  id: string;
  title: string;
  chapters?: Chapter[];
  currentChapter: Chapter;
  pages: ChapterPage[];
};

type BodyChapterGroup = {
  majorTitle: string;
  chapters: Array<Chapter & { subTitle: string }>;
};

function ChapterPageCards({ pages, highlightedPageOrder }: { pages: ChapterPage[]; highlightedPageOrder: number | null }) {
  return (
    <>
      {pages.map((page) => (
        <Card
          key={page.id}
          id={`page-${page.pageOrder}`}
          className={cn(
            'scroll-mt-24 border-white/8 bg-white/4 shadow-none transition',
            highlightedPageOrder === page.pageOrder ? 'ring-2 ring-amber-300/70 bg-amber-300/8' : ''
          )}
        >
          <CardHeader className="space-y-3">
            <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
              <CardTitle className="text-lg tracking-tight">Page {page.pageOrder}</CardTitle>
              <Badge variant="secondary">{page.sourcePath}</Badge>
            </div>
          </CardHeader>
          <CardContent>
            <MarkdownRenderer markdown={page.markdown || 'OCR 결과가 비어 있습니다.'} />
          </CardContent>
        </Card>
      ))}
    </>
  );
}

function splitChapterTitle(title: string) {
  const [majorTitle, ...rest] = title.split(' / ');
  return {
    majorTitle: (majorTitle ?? title).trim(),
    subTitle: (rest.join(' / ') || majorTitle || title).trim()
  };
}

function ChapterLink({ bookId, chapter, active }: { bookId: string; chapter: Chapter; active: boolean }) {
  const navigate = useSafeNavigate({ hardFallback: false });
  const href = `/books/${bookId}/chapters/${chapter.chapterOrder}`;

  function navigateToChapter() {
    navigate(href);
  }

  return (
    <button
      type="button"
      onClick={navigateToChapter}
      className="block w-full text-left"
    >
      <div
        className={cn(
          'flex items-start gap-2.5 rounded-2xl border border-white/8 px-2.5 py-2.5',
          active ? 'bg-white/10 text-foreground' : 'bg-white/4 text-muted-foreground hover:bg-white/7 hover:text-foreground'
        )}
      >
        <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-white/8 text-[11px] font-medium text-foreground">
          {String(chapter.chapterOrder).padStart(2, '0')}
        </div>
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-[13px] font-medium leading-tight text-inherit">{chapter.title}</p>
          {chapter.hasContent === false ? <p className="text-[11px] text-amber-200">OCR 누락</p> : null}
        </div>
      </div>
    </button>
  );
}

function ChapterNav({
  detail,
  currentChapter,
  sidebarCollapsed,
  onToggle
}: {
  detail: ChapterDetail;
  currentChapter: Chapter;
  sidebarCollapsed: boolean;
  onToggle: () => void;
}) {
  const chapters = detail.chapters ?? [];
  const frontMatterChapters = chapters.filter((chapter) => chapter.chapterType === 'FRONT_MATTER');
  const bodyChapters = chapters.filter((chapter) => chapter.chapterType !== 'FRONT_MATTER');
  const currentMajor = splitChapterTitle(currentChapter.title).majorTitle;
  const [expandedMajors, setExpandedMajors] = useState<Record<string, boolean>>({});
  const bodyGroups = useMemo(
    () =>
      bodyChapters.reduce<BodyChapterGroup[]>((groups, chapter) => {
        const { majorTitle, subTitle } = splitChapterTitle(chapter.title);
        const last = groups[groups.length - 1];
        if (last && last.majorTitle === majorTitle) {
          last.chapters.push({ ...chapter, subTitle });
          return groups;
        }
        groups.push({
          majorTitle,
          chapters: [{ ...chapter, subTitle }]
        });
        return groups;
      }, []),
    [bodyChapters]
  );

  useEffect(() => {
    setExpandedMajors((prev) => {
      const next: Record<string, boolean> = {};
      for (const group of bodyGroups) {
        next[group.majorTitle] = prev[group.majorTitle] ?? group.majorTitle === currentMajor;
      }
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      const unchanged =
        prevKeys.length === nextKeys.length &&
        nextKeys.every((key) => prev[key] === next[key]);
      return unchanged ? prev : next;
    });
  }, [bodyGroups, currentMajor]);

  function toggleMajorGroup(majorTitle: string) {
    setExpandedMajors((prev) => ({
      ...prev,
      [majorTitle]: !prev[majorTitle]
    }));
  }

  return (
    <Card
      className={cn(
        'relative flex h-full min-h-0 flex-col overflow-hidden border-transparent bg-white/6 backdrop-blur-xl shadow-xl shadow-black/20',
        sidebarCollapsed
          ? 'hidden'
          : 'w-full rounded-3xl'
      )}
    >
      <Button
        variant="secondary"
        size="icon-sm"
        className="absolute right-5 top-5 z-10 rounded-full border-0 bg-white/6 text-foreground shadow-none hover:bg-white/12"
        onClick={onToggle}
        aria-label="목차 접기"
      >
        <PanelLeftClose className="size-4" />
      </Button>
      <CardHeader className="space-y-3 pr-14 pb-5">
        <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Book Navigator</p>
        <CardTitle className="truncate text-[1.75rem] tracking-tight">{detail.title}</CardTitle>
      </CardHeader>
      <CardContent className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-5 pt-0">
        <div className="space-y-5">
          {frontMatterChapters.length > 0 ? (
            <div className="space-y-2.5">
              <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Front Matter</p>
              <div className="space-y-1.5">
                {frontMatterChapters.map((chapter) => (
                  <ChapterLink key={chapter.id} bookId={detail.id} chapter={chapter} active={chapter.chapterOrder === currentChapter.chapterOrder} />
                ))}
              </div>
            </div>
          ) : null}
          {bodyChapters.length > 0 ? (
            <div className="space-y-2.5">
              <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Body</p>
              <div className="space-y-3">
                {bodyGroups.map((group) => {
                  const expanded = expandedMajors[group.majorTitle] ?? group.majorTitle === currentMajor;
                  return (
                    <div key={group.majorTitle} className="rounded-2xl border border-white/8 bg-white/4 px-3 py-3">
                      <button
                        type="button"
                        onClick={() => toggleMajorGroup(group.majorTitle)}
                        aria-expanded={expanded}
                        className="flex w-full items-center justify-between gap-3 text-left"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-foreground">{group.majorTitle}</p>
                          <p className="text-[11px] text-muted-foreground">{group.chapters.length}개 소단원</p>
                        </div>
                        <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground', expanded ? '' : '-rotate-90')} />
                      </button>
                      {expanded ? (
                        <div className="mt-3 space-y-1.5">
                          {group.chapters.map((chapter) => (
                            <ChapterLink
                              key={chapter.id}
                              bookId={detail.id}
                              chapter={{ ...chapter, title: chapter.subTitle }}
                              active={chapter.chapterOrder === currentChapter.chapterOrder}
                            />
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

export default function ChapterReaderPage() {
  const { id, chapterOrder } = useParams<{ id: string; chapterOrder: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [detail, setDetail] = useState<ChapterDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [highlightedPageOrder, setHighlightedPageOrder] = useState<number | null>(null);

  useEffect(() => {
    const token = getAccessToken();
    if (!token) {
      router.push('/login');
      return;
    }

    apiFetch<ChapterDetail>(`/books/${id}/chapters/${chapterOrder}`, token)
      .then(setDetail)
      .catch((err) => setError(err instanceof Error ? err.message : '챕터 조회 실패'));
  }, [id, chapterOrder, router]);

  useEffect(() => {
    if (!detail?.chapters?.length) {
      return;
    }

    for (const chapter of detail.chapters) {
      router.prefetch(`/books/${detail.id}/chapters/${chapter.chapterOrder}`);
    }
  }, [detail, router]);

  const targetPageOrder = Number(searchParams.get('page') ?? '');

  useEffect(() => {
    if (!detail || !Number.isFinite(targetPageOrder) || targetPageOrder <= 0) {
      setHighlightedPageOrder(null);
      return;
    }

    const pageExists = detail.pages.some((page) => page.pageOrder === targetPageOrder);
    if (!pageExists) {
      setHighlightedPageOrder(null);
      return;
    }

    setHighlightedPageOrder(targetPageOrder);
    const timer = window.setTimeout(() => {
      document.getElementById(`page-${targetPageOrder}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'start'
      });
    }, 120);

    return () => window.clearTimeout(timer);
  }, [detail, targetPageOrder]);

  if (!detail) {
    return (
      <AppShell>
        {error ? (
          <Card className="border-destructive/30 bg-destructive/10">
            <CardContent className="p-5 text-sm text-destructive">{error}</CardContent>
          </Card>
        ) : null}
      </AppShell>
    );
  }

  const chapters = detail.chapters ?? [];
  const currentChapter = detail.currentChapter;
  const currentIndex = chapters.findIndex((chapter) => chapter.chapterOrder === currentChapter?.chapterOrder);
  const nextChapter = currentIndex >= 0 ? chapters[currentIndex + 1] ?? null : null;
  const prevChapter = currentIndex > 0 ? chapters[currentIndex - 1] ?? null : null;
  const toggleSidebar = () => setSidebarCollapsed((prev) => !prev);
  const desktopNavLeft = 'max(2rem, calc((100vw - 80rem) / 2 + 2rem))';
  const collapsedButtonLeft = desktopNavLeft;

  return (
    <AppShell>
      <div className="relative">
        <div className="hidden lg:block">
          {!sidebarCollapsed ? (
            <div className="fixed top-8 bottom-8 z-20 w-[288px]" style={{ left: desktopNavLeft }}>
              <ChapterNav
                detail={detail}
                currentChapter={currentChapter}
                sidebarCollapsed={false}
                onToggle={toggleSidebar}
              />
            </div>
          ) : (
            <Button
              variant="secondary"
              size="icon"
              className="fixed top-8 z-20 size-11 rounded-2xl border-0 bg-white/6 text-foreground shadow-none hover:bg-white/12"
              style={{ left: collapsedButtonLeft }}
              onClick={toggleSidebar}
              aria-label="목차 열기"
            >
              <PanelLeftOpen className="size-4" />
            </Button>
          )}

          <div className={cn('relative min-w-0', sidebarCollapsed ? 'ml-[60px]' : 'ml-[312px]')}>
            <Card className="min-w-0 border-white/10 bg-card/92 shadow-2xl shadow-black/20">
                <CardHeader className="space-y-5">
                  <SectionHeading
                    eyebrow={currentChapter.chapterType === 'FRONT_MATTER' ? 'Front Matter' : `Chapter ${currentChapter.chapterOrder}`}
                    title={currentChapter.title}
                    description={
                      currentChapter.hasContent === false
                        ? '목차에서만 감지된 챕터입니다. 본문 OCR은 아직 없습니다.'
                        : '페이지 단위로 렌더링된 OCR 결과를 표시합니다.'
                    }
                    actions={
                      <>
                        <NavButton href={`/books/${detail.id}`} variant="secondary" hardFallback={false}>목차로</NavButton>
                        {prevChapter ? (
                          <NavButton href={`/books/${detail.id}/chapters/${prevChapter.chapterOrder}`} variant="secondary" hardFallback={false}>
                            <ChevronLeft className="mr-2 size-4" />
                            이전 챕터
                          </NavButton>
                        ) : null}
                        {nextChapter ? (
                          <NavButton href={`/books/${detail.id}/chapters/${nextChapter.chapterOrder}`} hardFallback={false}>
                            다음 챕터
                            <ChevronRight className="ml-2 size-4" />
                          </NavButton>
                        ) : null}
                      </>
                    }
                  />
                  <div className="flex flex-wrap gap-2">
                    <Badge variant="secondary">페이지 {detail.pages.length}</Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-6">
                  {detail.pages.length > 0 ? (
                    <ChapterPageCards pages={detail.pages} highlightedPageOrder={highlightedPageOrder} />
                  ) : (
                    <>
                      <Separator className="bg-white/8" />
                      <MarkdownRenderer markdown={currentChapter.markdown} />
                    </>
                  )}
                </CardContent>
            </Card>
          </div>
        </div>

        <div className="lg:hidden">
          <Button
            variant="secondary"
            size="icon-sm"
            className={cn(
              'mb-4 rounded-full border-0 bg-white/6 shadow-none hover:bg-white/12',
              sidebarCollapsed ? 'inline-flex' : 'hidden'
            )}
            onClick={toggleSidebar}
            aria-label="목차 열기"
          >
            <PanelLeftOpen className="size-4" />
          </Button>

          {!sidebarCollapsed ? (
            <div className="mb-6 max-h-[75dvh]">
              <ChapterNav detail={detail} currentChapter={currentChapter} sidebarCollapsed={false} onToggle={toggleSidebar} />
            </div>
          ) : null}

          <Card className="min-w-0 border-white/10 bg-card/92 shadow-2xl shadow-black/20">
            <CardHeader className="space-y-5">
              <SectionHeading
                eyebrow={currentChapter.chapterType === 'FRONT_MATTER' ? 'Front Matter' : `Chapter ${currentChapter.chapterOrder}`}
                title={currentChapter.title}
                description={
                  currentChapter.hasContent === false
                    ? '목차에서만 감지된 챕터입니다. 본문 OCR은 아직 없습니다.'
                    : '페이지 단위로 렌더링된 OCR 결과를 표시합니다.'
                }
                actions={
                  <>
                    <NavButton href={`/books/${detail.id}`} variant="secondary">목차로</NavButton>
                    {prevChapter ? (
                      <NavButton href={`/books/${detail.id}/chapters/${prevChapter.chapterOrder}`} variant="secondary">
                        <ChevronLeft className="mr-2 size-4" />
                        이전 챕터
                      </NavButton>
                    ) : null}
                    {nextChapter ? (
                      <NavButton href={`/books/${detail.id}/chapters/${nextChapter.chapterOrder}`}>
                        다음 챕터
                        <ChevronRight className="ml-2 size-4" />
                      </NavButton>
                    ) : null}
                  </>
                }
              />
              <div className="flex flex-wrap gap-2">
                <Badge variant="secondary">페이지 {detail.pages.length}</Badge>
              </div>
            </CardHeader>
            <CardContent className="space-y-6">
              {detail.pages.length > 0 ? (
                <ChapterPageCards pages={detail.pages} highlightedPageOrder={highlightedPageOrder} />
              ) : (
                <>
                  <Separator className="bg-white/8" />
                  <MarkdownRenderer markdown={currentChapter.markdown} />
                </>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </AppShell>
  );
}
