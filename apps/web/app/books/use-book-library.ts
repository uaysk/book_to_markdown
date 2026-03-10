'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from '@book2md/ui';
import { apiFetch } from '@/lib/api';
import { clearSession, getAccessToken, getUser } from '@/lib/auth';

export type Book = {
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

export type User = { email: string; role: 'USER' | 'ADMIN' };

export function useBookLibrary() {
  const router = useRouter();
  const [books, setBooks] = useState<Book[]>([]);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [creating, setCreating] = useState(false);
  const [deletingBookId, setDeletingBookId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Book | null>(null);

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
    if (!token || !title.trim() || creating) return;
    setCreating(true);
    try {
      const book = await apiFetch<Book>('/books', token, {
        method: 'POST',
        body: JSON.stringify({ title })
      });
      setBooks((prev) => [{ ...book, uploadJobs: book.uploadJobs ?? [] }, ...prev]);
      setTitle('');
      toast.success(`'${book.title}' 책 생성 완료`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '책 생성 실패';
      setError(message);
      toast.error(message);
    } finally {
      setCreating(false);
    }
  }

  async function deleteBook() {
    const token = getAccessToken();
    if (!token || !deleteTarget || deletingBookId) return;
    setDeletingBookId(deleteTarget.id);

    try {
      await apiFetch<{ deleted: boolean; id: string }>(`/books/${deleteTarget.id}`, token, { method: 'DELETE' });
      setBooks((prev) => prev.filter((book) => book.id !== deleteTarget.id));
      toast.success(`'${deleteTarget.title}' 책 삭제 완료`);
      setDeleteTarget(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : '책 삭제 실패';
      setError(message);
      toast.error(message);
    } finally {
      setDeletingBookId(null);
    }
  }

  function logout() {
    clearSession();
    router.push('/login');
  }

  return {
    books,
    title,
    setTitle,
    error,
    user,
    creating,
    deletingBookId,
    deleteTarget,
    setDeleteTarget,
    createBook,
    deleteBook,
    logout
  };
}
