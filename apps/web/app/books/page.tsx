'use client';

import { LogOut, Mic, Plus, Settings2 } from 'lucide-react';
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input } from '@book2md/ui';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { ConfirmDialog } from '@/app/components/confirm-dialog';
import { NavButton } from '@/app/components/nav-button';
import { BookCardsGrid } from './book-cards-grid';
import { useBookLibrary } from './use-book-library';

export default function BooksPage() {
  const { books, title, setTitle, error, user, creating, deletingBookId, deleteTarget, setDeleteTarget, createBook, deleteBook, logout } =
    useBookLibrary();

  if (!user) return null;

  return (
    <AppShell>
      <Card className="border-white/10 bg-white/6 shadow-2xl shadow-black/20 backdrop-blur-xl">
        <CardHeader>
          <SectionHeading
            eyebrow="Library"
            title="홈"
            description={`${user.email} · ${user.role}`}
            actions={
              <>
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
        </CardHeader>
      </Card>

      <Card className="border-white/10 bg-card/90 shadow-xl shadow-black/20">
        <CardHeader>
          <CardTitle>새 책 생성</CardTitle>
          <CardDescription>책을 생성한 뒤 상세 화면에서 ZIP 또는 이미지 업로드를 시작합니다.</CardDescription>
        </CardHeader>
          <CardContent className="flex flex-col gap-3 sm:flex-row">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="예: 공학수학 1" />
          <Button onClick={createBook} type="button" className="sm:w-auto" disabled={creating || !title.trim()}>
            <Plus className="mr-2 size-4" />
            {creating ? '생성 중...' : '생성'}
          </Button>
        </CardContent>
      </Card>

      {error ? (
        <Card className="border-destructive/30 bg-destructive/10">
          <CardContent className="p-5 text-sm text-destructive">{error}</CardContent>
        </Card>
      ) : null}

      <Card className="border-white/10 bg-card/90 shadow-xl shadow-black/20">
        <CardHeader>
          <SectionHeading
            eyebrow="Books"
            title="책 목록"
            description="홈에서는 최근 책을 최대 두 줄까지만 보여줍니다. 전체 목록은 더보기에서 확인할 수 있습니다."
            actions={
              <NavButton href="/books/all" variant="secondary">
                더보기
              </NavButton>
            }
          />
        </CardHeader>
        <CardContent>
          <BookCardsGrid books={books} deletingBookId={deletingBookId} onRequestDelete={setDeleteTarget} preview />
        </CardContent>
      </Card>

      <Card className="border-white/10 bg-card/90 shadow-xl shadow-black/20">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Mic className="size-5" />
            녹음
          </CardTitle>
          <CardDescription>녹음 기능 준비 페이지로 이동합니다.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <NavButton href="/recordings" variant="secondary">
            녹음 메뉴 열기
          </NavButton>
        </CardContent>
      </Card>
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
