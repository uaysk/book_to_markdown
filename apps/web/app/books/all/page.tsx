'use client';

import { ChevronLeft, LogOut, Settings2 } from 'lucide-react';
import { Button, Card, CardContent } from '@book2md/ui';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { ConfirmDialog } from '@/app/components/confirm-dialog';
import { NavButton } from '@/app/components/nav-button';
import { BookCardsGrid } from '../book-cards-grid';
import { useBookLibrary } from '../use-book-library';

export default function AllBooksPage() {
  const { books, error, user, deletingBookId, deleteTarget, setDeleteTarget, deleteBook, logout } = useBookLibrary();

  if (!user) return null;

  return (
    <AppShell>
      <Card className="border-white/10 bg-white/6 shadow-2xl shadow-black/20 backdrop-blur-xl">
        <CardContent className="p-6">
          <SectionHeading
            eyebrow="Library"
            title="전체 책 목록"
            description={`${user.email} · ${user.role}`}
            actions={
              <>
                <NavButton href="/books" variant="secondary">
                  <ChevronLeft className="mr-2 size-4" />
                  홈으로
                </NavButton>
                {user.role === 'ADMIN' ? (
                  <NavButton href="/admin/settings" variant="secondary">
                    <Settings2 className="mr-2 size-4" />
                    Admin 설정
                  </NavButton>
                ) : null}
                <Button variant="secondary" onClick={logout}>
                  <LogOut className="mr-2 size-4" />
                  로그아웃
                </Button>
              </>
            }
          />
        </CardContent>
      </Card>

      {error ? (
        <Card className="border-destructive/30 bg-destructive/10">
          <CardContent className="p-5 text-sm text-destructive">{error}</CardContent>
        </Card>
      ) : null}

      <BookCardsGrid books={books} deletingBookId={deletingBookId} onRequestDelete={setDeleteTarget} />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open && !deletingBookId) setDeleteTarget(null);
        }}
        title="책 삭제"
        description={deleteTarget ? `'${deleteTarget.title}' 책을 삭제할까요? 이 작업은 되돌릴 수 없습니다.` : ''}
        confirmLabel="삭제"
        confirmVariant="destructive"
        pending={deletingBookId !== null}
        onConfirm={deleteBook}
      />
    </AppShell>
  );
}
