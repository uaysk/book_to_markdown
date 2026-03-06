'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LogOut, Plus, Settings2, Trash2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { clearSession, getAccessToken, getUser } from '@/lib/auth';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { ProgressRow } from '@/app/components/progress-row';
import { StatusBadge } from '@/app/components/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';


type Book = {
  id: string;
  title: string;
  createdAt: string;
  uploadJobs?: Array<{
    id: string;
    status: string;
    processedPages: number;
    totalPages: number;
    failedPages: number;
  }>;
};

type User = { email: string; role: 'USER' | 'ADMIN' };

export default function BooksPage() {
  const router = useRouter();
  const [books, setBooks] = useState<Book[]>([]);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);

  useEffect(() => {
    const token = getAccessToken();
    const currentUser = getUser<User>();
    if (!token || !currentUser) {
      router.push('/login');
      return;
    }
    setUser(currentUser);

    apiFetch<Book[]>('/books', token)
      .then(setBooks)
      .catch((err) => setError(err instanceof Error ? err.message : '목록 조회 실패'));
  }, [router]);

  async function createBook() {
    const token = getAccessToken();
    if (!token || !title.trim()) return;
    try {
      const book = await apiFetch<Book>('/books', token, {
        method: 'POST',
        body: JSON.stringify({ title })
      });
      setBooks((prev) => [{ ...book, uploadJobs: book.uploadJobs ?? [] }, ...prev]);
      setTitle('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '책 생성 실패');
    }
  }

  async function deleteBook(id: string, title: string) {
    const token = getAccessToken();
    if (!token) return;
    if (!window.confirm(`'${title}' 책을 삭제할까요? 이 작업은 되돌릴 수 없습니다.`)) return;

    try {
      await apiFetch<{ deleted: boolean; id: string }>(`/books/${id}`, token, { method: 'DELETE' });
      setBooks((prev) => prev.filter((book) => book.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : '책 삭제 실패');
    }
  }

  if (!user) return null;

  return (
    <AppShell>
      <Card className="border-white/10 bg-white/6 shadow-2xl shadow-black/20 backdrop-blur-xl">
        <CardHeader>
          <SectionHeading
            eyebrow="Library"
            title="책 작업 공간"
            description={`${user.email} · ${user.role}`}
            actions={
              <>
                {user.role === 'ADMIN' ? (
                  <Button asChild variant="secondary">
                    <Link href="/admin/settings">
                      <Settings2 className="mr-2 size-4" />
                      Admin 설정
                    </Link>
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  onClick={() => {
                    clearSession();
                    router.push('/login');
                  }}
                >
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
          <Button onClick={createBook} type="button" className="sm:w-auto">
            <Plus className="mr-2 size-4" />
            생성
          </Button>
        </CardContent>
      </Card>

      {error ? (
        <Card className="border-destructive/30 bg-destructive/10">
          <CardContent className="p-5 text-sm text-destructive">{error}</CardContent>
        </Card>
      ) : null}

      <section className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {books.map((book) => {
          const latestJob = book.uploadJobs?.[0];
          const percent = latestJob && latestJob.totalPages > 0 ? Math.round((latestJob.processedPages / latestJob.totalPages) * 100) : 0;

          return (
            <Card key={book.id} className="border-white/10 bg-white/6 shadow-xl shadow-black/15 backdrop-blur-xl">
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
                <Button asChild>
                  <Link href={`/books/${book.id}`}>상세 보기</Link>
                </Button>
                <Button variant="secondary" onClick={() => deleteBook(book.id, book.title)}>
                  <Trash2 className="mr-2 size-4" />
                  삭제
                </Button>
              </CardContent>
            </Card>
          );
        })}
      </section>
    </AppShell>
  );
}
