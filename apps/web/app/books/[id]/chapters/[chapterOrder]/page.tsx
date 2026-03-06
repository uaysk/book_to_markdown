'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { apiFetch } from '../../../../../lib/api';
import { getAccessToken } from '../../../../../lib/auth';
import { MarkdownRenderer } from '../../../../components/markdown-renderer';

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

  const chapters = detail?.chapters ?? [];
  const frontMatterChapters = chapters.filter((chapter) => chapter.chapterType === 'FRONT_MATTER');
  const bodyChapters = chapters.filter((chapter) => chapter.chapterType !== 'FRONT_MATTER');
  const currentChapter = detail?.currentChapter ?? null;
  const currentIndex = chapters.findIndex((chapter) => chapter.chapterOrder === currentChapter?.chapterOrder);
  const nextChapter = currentIndex >= 0 ? chapters[currentIndex + 1] ?? null : null;
  const prevChapter = currentIndex > 0 ? chapters[currentIndex - 1] ?? null : null;

  if (!detail) {
    return (
      <main className="container">
        {error ? <section className="card muted">{error}</section> : null}
      </main>
    );
  }

  if (!currentChapter) {
    return (
      <main className="container chapter-shell">
        <section className="card">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div>
              <p className="eyebrow">Chapter Reader</p>
              <h1>{detail.title}</h1>
            </div>
            <Link href={`/books/${detail.id}`}>
              <button className="secondary" type="button">
                책으로 돌아가기
              </button>
            </Link>
          </div>
          <p className="muted">해당 챕터를 찾지 못했습니다.</p>
        </section>
      </main>
    );
  }

  return (
    <main className={`container chapter-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}>
      <section className={`chapter-sidebar card${sidebarCollapsed ? ' collapsed' : ''}`}>
        <div className="sidebar-header">
          <div>
            <p className="eyebrow">Book Navigator</p>
            {!sidebarCollapsed ? <h1 style={{ marginTop: 0 }}>{detail.title}</h1> : null}
          </div>
          <button className="secondary" type="button" onClick={() => setSidebarCollapsed((prev) => !prev)}>
            {sidebarCollapsed ? '펼치기' : '접기'}
          </button>
        </div>
        {!sidebarCollapsed && frontMatterChapters.length > 0 ? (
          <>
            <p className="eyebrow" style={{ marginTop: 18 }}>
              Front Matter
            </p>
            <div className="chapter-list">
              {frontMatterChapters.map((chapter) => (
                <Link
                  key={chapter.id}
                  href={`/books/${detail.id}/chapters/${chapter.chapterOrder}`}
                  className={`chapter-link ${chapter.chapterOrder === currentChapter.chapterOrder ? 'active' : ''}`}
                >
                  <span className="chapter-index">{String(chapter.chapterOrder).padStart(2, '0')}</span>
                  <span>
                    {chapter.title}
                    {chapter.hasContent === false ? ' · OCR 누락' : ''}
                  </span>
                </Link>
              ))}
            </div>
          </>
        ) : null}
        {!sidebarCollapsed && bodyChapters.length > 0 ? (
          <>
            <p className="eyebrow" style={{ marginTop: 18 }}>
              Body
            </p>
            <div className="chapter-list">
              {bodyChapters.map((chapter) => (
                <Link
                  key={chapter.id}
                  href={`/books/${detail.id}/chapters/${chapter.chapterOrder}`}
                  className={`chapter-link ${chapter.chapterOrder === currentChapter.chapterOrder ? 'active' : ''}`}
                >
                  <span className="chapter-index">{String(chapter.chapterOrder).padStart(2, '0')}</span>
                  <span>
                    {chapter.title}
                    {chapter.hasContent === false ? ' · OCR 누락' : ''}
                  </span>
                </Link>
              ))}
            </div>
          </>
        ) : null}
      </section>

      <section className="chapter-view card">
        <div className="reader-topbar">
          <div>
            <p className="eyebrow">
              {currentChapter.chapterType === 'FRONT_MATTER' ? 'Front Matter' : 'Chapter'} {currentChapter.chapterOrder}
            </p>
            <h2 style={{ marginBottom: 6 }}>{currentChapter.title}</h2>
            {currentChapter.hasContent === false ? (
              <p className="muted">목차에서만 감지된 챕터입니다. 본문 OCR은 아직 없습니다.</p>
            ) : (
              <p className="muted">페이지 단위로 렌더링된 OCR 결과를 표시합니다.</p>
            )}
            <p className="muted">{currentChapter.markdownKey}</p>
          </div>
          <div className="row">
            <Link href={`/books/${detail.id}`}>
              <button className="secondary" type="button">
                목차로
              </button>
            </Link>
            {prevChapter ? (
              <Link href={`/books/${detail.id}/chapters/${prevChapter.chapterOrder}`}>
                <button className="secondary" type="button">
                  이전 챕터
                </button>
              </Link>
            ) : null}
            {nextChapter ? (
              <Link href={`/books/${detail.id}/chapters/${nextChapter.chapterOrder}`}>
                <button type="button">다음 챕터</button>
              </Link>
            ) : null}
          </div>
        </div>

        <div className="reader-body">
          {detail.pages.length > 0 ? (
            <div className="page-stack">
              {detail.pages.map((page) => (
                <article key={page.id} className="page-card">
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <strong>Page {page.pageOrder}</strong>
                    <span className="muted">{page.sourcePath}</span>
                  </div>
                  {page.markdownKey ? <p className="muted">{page.markdownKey}</p> : null}
                  <MarkdownRenderer markdown={page.markdown || 'OCR 결과가 비어 있습니다.'} />
                </article>
              ))}
            </div>
          ) : (
            <MarkdownRenderer markdown={currentChapter.markdown} />
          )}
        </div>
      </section>
    </main>
  );
}
