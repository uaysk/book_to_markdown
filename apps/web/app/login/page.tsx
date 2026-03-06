'use client';

import { FormEvent, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '../../lib/api';
import { setSession } from '../../lib/auth';

type AuthResponse = {
  accessToken: string;
  user: { id: string; email: string; role: 'USER' | 'ADMIN' };
};

export default function LoginPage() {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  async function submit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const data = await apiFetch<AuthResponse>(`/auth/${mode}`, undefined, {
        method: 'POST',
        body: JSON.stringify({ email, password })
      });
      setSession(data.accessToken, data.user);
      router.push('/books');
    } catch (err) {
      setError(err instanceof Error ? err.message : '요청 실패');
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="container">
      <section className="card" style={{ maxWidth: 520, margin: '60px auto 0' }}>
        <h1>Book OCR to Markdown</h1>
        <p className="muted">llama.cpp VLM 런타임 탐지 기반 OCR</p>
        <div className="row" style={{ marginBottom: 12 }}>
          <button className={mode === 'login' ? '' : 'secondary'} onClick={() => setMode('login')} type="button">
            로그인
          </button>
          <button className={mode === 'register' ? '' : 'secondary'} onClick={() => setMode('register')} type="button">
            회원가입
          </button>
        </div>
        <form onSubmit={submit} className="grid">
          <input placeholder="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <input
            placeholder="password (8+)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            type="password"
          />
          <button disabled={loading} type="submit">
            {loading ? '처리 중...' : mode === 'login' ? '로그인' : '회원가입'}
          </button>
        </form>
        {error && <p className="muted">{error}</p>}
      </section>
    </main>
  );
}
