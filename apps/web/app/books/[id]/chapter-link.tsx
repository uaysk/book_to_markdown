'use client';

import { useSafeNavigate } from '@/app/components/nav-button';
import type { Chapter } from './book-detail.types';

export function ChapterLink({ bookId, chapter }: { bookId: string; chapter: Chapter }) {
  const navigate = useSafeNavigate();
  const href = `/books/${bookId}/chapters/${chapter.chapterOrder}`;

  function navigateToChapter() {
    navigate(href);
  }

  return (
    <button
      type="button"
      onClick={navigateToChapter}
      className="flex w-full items-start gap-3 rounded-2xl border border-white/8 bg-white/4 px-3 py-3 text-left hover:bg-white/7"
    >
      <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-white/8 text-xs font-medium text-foreground">
        {String(chapter.chapterOrder).padStart(2, '0')}
      </div>
      <div className="min-w-0 space-y-1">
        <p className="truncate text-sm font-medium text-foreground">{chapter.title}</p>
        {chapter.hasContent === false ? <p className="text-xs text-amber-200">OCR 누락</p> : null}
      </div>
    </button>
  );
}
