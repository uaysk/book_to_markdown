'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '../../lib/api';
import { clearSession, getAccessToken, getUser } from '../../lib/auth';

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
    const ok = window.confirm(`'${title}' 책을 삭제할까요? 이 작업은 되돌릴 수 없습니다.`);
    if (!ok) return;

    try {
      await apiFetch<{ deleted: boolean; id: string }>(`/books/${id}`, token, {
        method: 'DELETE'
      });
      setBooks((prev) => prev.filter((book) => book.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : '책 삭제 실패');
    }
  }

  if (!user) return null;

  return (
    <main className="container">
      <section className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div>
            <h1 style={{ marginBottom: 4 }}>책 목록</h1>
            <p className="muted">{user.email} ({user.role})</p>
          </div>
          <div className="row">
            {user.role === 'ADMIN' && (
              <Link href="/admin/settings">
                <button className="secondary" type="button">
                  Admin 설정
                </button>
              </Link>
            )}
            <button
              className="secondary"
              type="button"
              onClick={() => {
                clearSession();
                router.push('/login');
              }}
            >
              로그아웃
            </button>
          </div>
        </div>
      </section>

      <section className="card">
        <h2>새 책 생성</h2>
        <div className="row">
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="책 제목" />
          <button onClick={createBook} type="button">
            생성
          </button>
        </div>
      </section>

      {error && <section className="card muted">{error}</section>}

      <section className="grid two">
        {books.map((book) => {
          const latestJob = book.uploadJobs?.[0];
          return (
            <article key={book.id} className="card">
              <h3 style={{ marginTop: 0 }}>{book.title}</h3>
              <p className="muted">{new Date(book.createdAt).toLocaleString()}</p>
              <Link href={`/books/${book.id}`}>
                <button type="button">상세 보기</button>
              </Link>
              <button
                className="secondary"
                type="button"
                onClick={() => deleteBook(book.id, book.title)}
                style={{ marginLeft: 8, borderColor: '#8a1f1f', color: '#8a1f1f' }}
              >
                삭제
              </button>
              {latestJob && (
                <p className="muted" style={{ marginTop: 10 }}>
                  최근 작업: {latestJob.status} ({latestJob.processedPages}/{latestJob.totalPages})
                </p>
              )}
            </article>
          );
        })}
      </section>
    </main>
  );
}
