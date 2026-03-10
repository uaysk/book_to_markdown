'use client';

import { Trash2 } from 'lucide-react';
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, cn } from '@book2md/ui';
import { NavButton } from '@/app/components/nav-button';
import { ProgressRow } from '@/app/components/progress-row';
import { StatusBadge } from '@/app/components/status-badge';
import type { Book } from './use-book-library';

function previewVisibilityClass(index: number) {
  if (index < 2) return '';
  if (index < 4) return 'hidden lg:block';
  if (index < 6) return 'hidden xl:block';
  return 'hidden';
}

export function BookCardsGrid({
  books,
  deletingBookId,
  onRequestDelete,
  preview = false
}: {
  books: Book[];
  deletingBookId: string | null;
  onRequestDelete: (book: Book) => void;
  preview?: boolean;
}) {
  if (books.length === 0) {
    return (
      <Card className="border-white/10 bg-white/5 shadow-xl shadow-black/15 backdrop-blur-xl">
        <CardHeader>
          <CardTitle>책이 아직 없습니다.</CardTitle>
          <CardDescription>위에서 새 책을 만든 뒤 OCR 작업을 시작할 수 있습니다.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <section className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
      {books.map((book, index) => {
        const latestJob = book.uploadJobs?.[0];
        const percent = latestJob && latestJob.totalPages > 0 ? Math.round((latestJob.processedPages / latestJob.totalPages) * 100) : 0;

        return (
          <Card
            key={book.id}
            className={cn(
              'border-white/10 bg-white/6 shadow-xl shadow-black/15 backdrop-blur-xl',
              preview ? previewVisibilityClass(index) : ''
            )}
          >
            <CardHeader className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-2">
                  <CardTitle className="text-2xl tracking-tight">{book.title}</CardTitle>
                  <CardDescription>{new Date(book.createdAt).toLocaleString()}</CardDescription>
                </div>
                {latestJob ? <StatusBadge status={latestJob.status} /> : <Badge variant="secondary">대기</Badge>}
              </div>
              {latestJob ? (
                <ProgressRow
                  label="최근 작업"
                  value={percent}
                  meta={`${latestJob.processedPages}/${latestJob.totalPages} 페이지, 실패 ${latestJob.failedPages}`}
                />
              ) : null}
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2">
              <NavButton href={`/books/${book.id}`}>상세 보기</NavButton>
              <Button variant="secondary" onClick={() => onRequestDelete(book)} disabled={deletingBookId === book.id}>
                <Trash2 className="mr-2 size-4" />
                {deletingBookId === book.id ? '삭제 중...' : '삭제'}
              </Button>
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}
