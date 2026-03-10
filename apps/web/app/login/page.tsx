'use client';

import { FormEvent, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, BookOpenText, ShieldCheck } from 'lucide-react';
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Label, Tabs, TabsList, TabsTrigger, toast } from '@book2md/ui';
import { apiFetch } from '@/lib/api';
import { getAccessToken, getUser, setSession } from '@/lib/auth';
import { AppShell } from '@/app/components/app-shell';


type AuthResponse = {
  accessToken: string;
  refreshToken: string;
  user: { id: string; email: string; role: 'USER' | 'ADMIN' };
};

type BootstrapStatus = {
  bootstrapRequired: boolean;
  userCount: number;
};

export default function LoginPage() {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [bootstrap, setBootstrap] = useState<BootstrapStatus | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  useEffect(() => {
    const token = getAccessToken();
    const user = getUser<{ id: string }>();
    if (token && user) {
      router.push('/books');
      return;
    }

    apiFetch<BootstrapStatus>('/auth/bootstrap-status')
      .then((data) => {
        setBootstrap(data);
        setMode(data.bootstrapRequired ? 'register' : 'login');
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : '초기 상태 조회 실패');
      });
  }, [router]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const data = await apiFetch<AuthResponse>(`/auth/${mode}`, undefined, {
        method: 'POST',
        body: JSON.stringify({ email, password })
      });
      setSession(data.accessToken, data.refreshToken, data.user);
      toast.success(
        mode === 'login'
          ? '로그인 완료'
          : bootstrap?.bootstrapRequired
            ? '최초 관리자 계정 생성 완료'
            : '회원가입 완료'
      );
      router.push('/books');
    } catch (err) {
      const message = err instanceof Error ? err.message : '요청 실패';
      setError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <AppShell className="justify-center">
      <div className="grid gap-6 lg:grid-cols-[1.05fr_0.95fr]">
        <Card className="overflow-hidden border-white/10 bg-white/6 shadow-2xl shadow-black/25 backdrop-blur-xl">
          <CardHeader className="space-y-6 p-8 sm:p-10">
            <div className="inline-flex w-fit items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs uppercase tracking-[0.22em] text-muted-foreground">
              <ShieldCheck className="size-3.5" />
              Private OCR Workspace
            </div>
            <div className="space-y-3">
              <CardTitle className="text-4xl leading-none tracking-tight sm:text-5xl">Book OCR to Markdown</CardTitle>
              <CardDescription className="max-w-xl text-sm leading-7 text-muted-foreground sm:text-base">
                OCR, chapter recovery, markdown rendering, semantic search까지 한 화면에서 관리하는 교재 작업 공간입니다.
              </CardDescription>
            </div>
            <div className="grid gap-3 text-sm text-muted-foreground sm:grid-cols-2">
              <div className="rounded-2xl border border-white/8 bg-white/4 p-4">
                <BookOpenText className="mb-3 size-4 text-amber-200" />
                ZIP 업로드, 다중 이미지 업로드, OCR 큐 스트리밍 미리보기를 한 흐름으로 제공합니다.
              </div>
              <div className="rounded-2xl border border-white/8 bg-white/4 p-4">
                <ArrowRight className="mb-3 size-4 text-sky-200" />
                수식 복구, 구조 재정리, 챕터 리더까지 같은 모델 흐름 위에서 이어집니다.
              </div>
            </div>
          </CardHeader>
        </Card>

        <Card className="border-white/10 bg-card/90 shadow-2xl shadow-black/20 backdrop-blur-xl">
          <CardHeader className="space-y-4">
            <div>
              <CardTitle className="text-2xl tracking-tight">
                {bootstrap?.bootstrapRequired ? '최초 관리자 생성' : '접속'}
              </CardTitle>
              <CardDescription>
                {bootstrap?.bootstrapRequired
                  ? '사용자 계정이 없습니다. 첫 회원가입 계정은 자동으로 관리자 권한을 가집니다.'
                  : 'JWT 기반 로그인/회원가입을 지원합니다.'}
              </CardDescription>
            </div>
            {bootstrap?.bootstrapRequired ? null : (
              <Tabs value={mode} onValueChange={(value) => setMode(value as 'login' | 'register')}>
                <TabsList className="grid w-full grid-cols-2 bg-white/6">
                  <TabsTrigger value="login">로그인</TabsTrigger>
                  <TabsTrigger value="register">회원가입</TabsTrigger>
                </TabsList>
              </Tabs>
            )}
          </CardHeader>
          <CardContent>
            <form onSubmit={submit} className="space-y-5">
              <div className="space-y-2">
                <Label htmlFor="email">Email</Label>
                <Input
                  id="email"
                  type="email"
                  autoComplete="email"
                  placeholder="admin@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="password">Password</Label>
                <Input
                  id="password"
                  autoComplete={bootstrap?.bootstrapRequired || mode === 'register' ? 'new-password' : 'current-password'}
                  placeholder="password (8+)"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  type="password"
                />
              </div>
              {error ? <p className="text-sm text-destructive">{error}</p> : null}
              <Button className="w-full" disabled={loading} type="submit">
                {loading
                  ? '처리 중...'
                  : bootstrap?.bootstrapRequired
                    ? '관리자 계정 생성'
                    : mode === 'login'
                      ? '로그인'
                      : '회원가입'}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </AppShell>
  );
}
