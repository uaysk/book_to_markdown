'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen, Rows3 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { getAccessToken } from '@/lib/auth';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { MarkdownRenderer } from '@/app/components/markdown-renderer';
import { StatusBadge } from '@/app/components/status-badge';
import { Badge } from '@book2md/ui/components/ui/badge';
import { Button } from '@book2md/ui/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@book2md/ui/components/ui/card';
import { ScrollArea } from '@book2md/ui/components/ui/scroll-area';
import { Separator } from '@book2md/ui/components/ui/separator';
import { cn } from '@book2md/ui/lib/utils';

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

function ChapterLink({ bookId, chapter, active }: { bookId: string; chapter: Chapter; active: boolean }) {
  return (
    <Link href={`/books/${bookId}/chapters/${chapter.chapterOrder}`}>
      <div
        className={cn(
          'flex items-start gap-3 rounded-2xl border border-white/8 px-3 py-3 transition-colors',
          active ? 'bg-white/10 text-foreground' : 'bg-white/4 text-muted-foreground hover:bg-white/7 hover:text-foreground'
        )}
      >
        <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-white/8 text-xs font-medium text-foreground">
          {String(chapter.chapterOrder).padStart(2, '0')}
        </div>
        <div className="min-w-0 space-y-1">
          <p className="truncate text-sm font-medium text-inherit">{chapter.title}</p>
          {chapter.hasContent === false ? <p className="text-xs text-amber-200">OCR 누락</p> : null}
        </div>
      </div>
    </Link>
  );
}

export default function ChapterReaderPage() {
  const { id, chapterOrder } = useParams<{ id: string; chapterOrder: string }>();
  const router = useRouter();
  const [detail, setDetail] = useState<ChapterDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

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
  const frontMatterChapters = chapters.filter((chapter) => chapter.chapterType === 'FRONT_MATTER');
  const bodyChapters = chapters.filter((chapter) => chapter.chapterType !== 'FRONT_MATTER');
  const currentChapter = detail.currentChapter;
  const currentIndex = chapters.findIndex((chapter) => chapter.chapterOrder === currentChapter?.chapterOrder);
  const nextChapter = currentIndex >= 0 ? chapters[currentIndex + 1] ?? null : null;
  const prevChapter = currentIndex > 0 ? chapters[currentIndex - 1] ?? null : null;

  return (
    <AppShell>
      <div className={cn('grid gap-6', sidebarCollapsed ? 'lg:grid-cols-[88px_minmax(0,1fr)]' : 'lg:grid-cols-[320px_minmax(0,1fr)]')}>
        <Card className="sticky top-6 h-fit border-white/10 bg-white/6 shadow-xl shadow-black/20 backdrop-blur-xl">
          <CardHeader className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              {!sidebarCollapsed ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Book Navigator</p>
                  <CardTitle className="text-2xl tracking-tight">{detail.title}</CardTitle>
                </div>
              ) : <Rows3 className="size-5 text-muted-foreground" />}
              <Button variant="secondary" size="sm" onClick={() => setSidebarCollapsed((prev) => !prev)}>
                {sidebarCollapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
              </Button>
            </div>
          </CardHeader>
          {!sidebarCollapsed ? (
            <CardContent>
              <ScrollArea className="h-[calc(100vh-14rem)] pr-3">
                <div className="space-y-6">
                  {frontMatterChapters.length > 0 ? (
                    <div className="space-y-3">
                      <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Front Matter</p>
                      <div className="space-y-2">
                        {frontMatterChapters.map((chapter) => (
                          <ChapterLink key={chapter.id} bookId={detail.id} chapter={chapter} active={chapter.chapterOrder === currentChapter.chapterOrder} />
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {bodyChapters.length > 0 ? (
                    <div className="space-y-3">
                      <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Body</p>
                      <div className="space-y-2">
                        {bodyChapters.map((chapter) => (
                          <ChapterLink key={chapter.id} bookId={detail.id} chapter={chapter} active={chapter.chapterOrder === currentChapter.chapterOrder} />
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </ScrollArea>
            </CardContent>
          ) : null}
        </Card>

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
                  <StatusBadge status={currentChapter.hasContent === false ? 'OCR_MISSING' : 'READY'} />
                  <Button asChild variant="secondary">
                    <Link href={`/books/${detail.id}`}>목차로</Link>
                  </Button>
                  {prevChapter ? (
                    <Button asChild variant="secondary">
                      <Link href={`/books/${detail.id}/chapters/${prevChapter.chapterOrder}`}>
                        <ChevronLeft className="mr-2 size-4" />
                        이전 챕터
                      </Link>
                    </Button>
                  ) : null}
                  {nextChapter ? (
                    <Button asChild>
                      <Link href={`/books/${detail.id}/chapters/${nextChapter.chapterOrder}`}>
                        다음 챕터
                        <ChevronRight className="ml-2 size-4" />
                      </Link>
                    </Button>
                  ) : null}
                </>
              }
            />
            <div className="flex flex-wrap gap-2">
              <Badge variant="secondary">{currentChapter.markdownKey}</Badge>
              <Badge variant="secondary">페이지 {detail.pages.length}</Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-6">
            {detail.pages.length > 0 ? (
              detail.pages.map((page) => (
                <Card key={page.id} className="border-white/8 bg-white/4 shadow-none">
                  <CardHeader className="space-y-3">
                    <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                      <CardTitle className="text-lg tracking-tight">Page {page.pageOrder}</CardTitle>
                      <Badge variant="secondary">{page.sourcePath}</Badge>
                    </div>
                    {page.markdownKey ? <p className="text-xs text-muted-foreground">{page.markdownKey}</p> : null}
                  </CardHeader>
                  <CardContent>
                    <MarkdownRenderer markdown={page.markdown || 'OCR 결과가 비어 있습니다.'} />
                  </CardContent>
                </Card>
              ))
            ) : (
              <>
                <Separator className="bg-white/8" />
                <MarkdownRenderer markdown={currentChapter.markdown} />
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </AppShell>
  );
}
