'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Cpu, SearchCheck, Settings2, WandSparkles, Waypoints } from 'lucide-react';
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, toast } from '@book2md/ui';
import { apiFetch } from '@/lib/api';
import { getAccessToken, getUser } from '@/lib/auth';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { NavButton } from '@/app/components/nav-button';


type User = { role: 'USER' | 'ADMIN' };
type Settings = { ocrDefaultModel: string | null; llmDefaultModel: string | null; embeddingModel: string; modelRequestConcurrency: number };
type ModelRow = { id: string; isVlm: boolean };
type Health = {
  status: 'ok' | 'degraded';
  database: { ok: boolean };
  queue: {
    ok: boolean;
    counts?: {
      active?: number;
      waiting?: number;
      failed?: number;
      upload?: { active?: number; waiting?: number; failed?: number };
      embedding?: { active?: number; waiting?: number; failed?: number };
    };
  };
  worker: { ok: boolean; ageMs?: number | null; seenAt?: string | null };
};

export default function AdminSettingsPage() {
  const router = useRouter();
  const [models, setModels] = useState<ModelRow[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedLlmModel, setSelectedLlmModel] = useState('');
  const [selectedEmbeddingModel, setSelectedEmbeddingModel] = useState('');
  const [selectedConcurrency, setSelectedConcurrency] = useState('1');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);

  async function reload(token: string) {
    const [m, s] = await Promise.all([
      apiFetch<{ models: ModelRow[] }>('/system/models/openai', token),
      apiFetch<Settings>('/system/settings', token)
    ]);
    setModels(m.models);
    setSettings(s);
    setSelectedModel((prev) => prev || (s.ocrDefaultModel ?? m.models[0]?.id ?? ''));
    setSelectedLlmModel((prev) => prev || (s.llmDefaultModel ?? s.ocrDefaultModel ?? m.models[0]?.id ?? ''));
    const firstEmbedding = m.models.find((model) => model.id.toLowerCase().includes('embed'))?.id;
    setSelectedEmbeddingModel((prev) => prev || (s.embeddingModel ?? firstEmbedding ?? m.models[0]?.id ?? ''));
    setSelectedConcurrency(String(s.modelRequestConcurrency ?? 1));
  }

  async function reloadHealth(token: string) {
    const healthData = await apiFetch<Health>('/system/health', token);
    setHealth(healthData);
  }

  useEffect(() => {
    const token = getAccessToken();
    const user = getUser<User>();
    if (!token || !user || user.role !== 'ADMIN') {
      router.push('/books');
      return;
    }

    reload(token)
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : '모델 목록 로딩 실패');
      })
      .finally(() => setLoading(false));

    reloadHealth(token).catch(() => undefined);
    const timer = setInterval(() => {
      void reloadHealth(token).catch(() => undefined);
    }, 15000);

    return () => clearInterval(timer);
  }, [router]);

  async function save() {
    const token = getAccessToken();
    if (!token || !selectedModel) return;
    try {
      await apiFetch<{ ocrDefaultModel: string }>('/admin/system/settings/ocr-model', token, {
        method: 'PUT',
        body: JSON.stringify({ modelId: selectedModel })
      });
      setMessage('OCR 기본 모델 저장 완료');
      setSettings((prev) => (prev ? { ...prev, ocrDefaultModel: selectedModel } : prev));
      toast.success('OCR 기본 모델 저장 완료');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'OCR 기본 모델 저장 실패';
      setLoadError(message);
      toast.error(message);
    }
  }

  async function saveEmbeddingModel() {
    const token = getAccessToken();
    if (!token || !selectedEmbeddingModel) return;
    try {
      await apiFetch<{ embeddingModel: string }>('/admin/system/settings/embedding-model', token, {
        method: 'PUT',
        body: JSON.stringify({ modelId: selectedEmbeddingModel })
      });
      setSettings((prev) => (prev ? { ...prev, embeddingModel: selectedEmbeddingModel } : prev));
      setMessage('임베딩 모델 저장 완료');
      toast.success('임베딩 모델 저장 완료');
    } catch (err) {
      const message = err instanceof Error ? err.message : '임베딩 모델 저장 실패';
      setLoadError(message);
      toast.error(message);
    }
  }

  async function saveLlmModel() {
    const token = getAccessToken();
    if (!token || !selectedLlmModel) return;
    try {
      await apiFetch<{ llmDefaultModel: string }>('/admin/system/settings/llm-model', token, {
        method: 'PUT',
        body: JSON.stringify({ modelId: selectedLlmModel })
      });
      setSettings((prev) => (prev ? { ...prev, llmDefaultModel: selectedLlmModel } : prev));
      setMessage('LLM 후처리 모델 저장 완료');
      toast.success('LLM 후처리 모델 저장 완료');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'LLM 후처리 모델 저장 실패';
      setLoadError(message);
      toast.error(message);
    }
  }

  async function saveConcurrency() {
    const token = getAccessToken();
    const value = Number(selectedConcurrency);
    if (!token || !Number.isInteger(value) || value < 1 || value > 32) {
      setLoadError('전역 동시 요청 수는 1~32 사이의 정수여야 합니다.');
      return;
    }
    try {
      await apiFetch<{ modelRequestConcurrency: number }>('/admin/system/settings/model-request-concurrency', token, {
        method: 'PUT',
        body: JSON.stringify({ value })
      });
      setSettings((prev) => (prev ? { ...prev, modelRequestConcurrency: value } : prev));
      setMessage('전역 모델 동시 요청 수 저장 완료');
      toast.success('전역 모델 동시 요청 수 저장 완료');
    } catch (err) {
      const message = err instanceof Error ? err.message : '전역 모델 동시 요청 수 저장 실패';
      setLoadError(message);
      toast.error(message);
    }
  }

  async function probeVlmModels() {
    const token = getAccessToken();
    if (!token) return;
    setProbing(true);
    setMessage('');
    setLoadError(null);
    try {
      const result = await apiFetch<{ vlmCount: number }>('/admin/system/models/probe-vlm', token, {
        method: 'POST'
      });
      await reload(token);
      setMessage(`VLM 검증 완료: ${result.vlmCount}개`);
      toast.success(`VLM 검증 완료: ${result.vlmCount}개`);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'VLM 검증 실패');
      toast.error(err instanceof Error ? err.message : 'VLM 검증 실패');
    } finally {
      setProbing(false);
    }
  }

  return (
    <AppShell>
      <Card className="border-white/10 bg-white/6 shadow-2xl shadow-black/20 backdrop-blur-xl">
        <CardHeader>
          <SectionHeading
            eyebrow="Admin"
            title="시스템 모델 설정"
            description="OCR 기본 모델과 임베딩 모델을 분리해서 관리합니다. VLM 라벨은 수동 검증 후에만 표시됩니다."
            actions={
              <>
                {health ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">{health.status === 'ok' ? 'System OK' : 'System Degraded'}</Badge>
                    <Badge variant="secondary">DB {health.database.ok ? '정상' : '장애'}</Badge>
                    <Badge variant="secondary">Queue A:{health.queue.counts?.active ?? 0} W:{health.queue.counts?.waiting ?? 0}</Badge>
                    <Badge variant="secondary">
                      OCR A:{health.queue.counts?.upload?.active ?? 0} W:{health.queue.counts?.upload?.waiting ?? 0}
                    </Badge>
                    <Badge variant="secondary">
                      Embed A:{health.queue.counts?.embedding?.active ?? 0} W:{health.queue.counts?.embedding?.waiting ?? 0}
                    </Badge>
                    <Badge variant="secondary">Worker {health.worker.ok ? '정상' : '끊김'}{typeof health.worker.ageMs === 'number' ? ` · ${Math.round(health.worker.ageMs / 1000)}s` : ''}</Badge>
                  </div>
                ) : null}
                <NavButton href="/books" variant="secondary">목록으로</NavButton>
              </>
            }
          />
        </CardHeader>
        {health ? (
          <CardContent className="pt-0">
            <div className="flex flex-wrap gap-2 text-sm text-muted-foreground">
              <span>worker 마지막 heartbeat: {health.worker.seenAt ? new Date(health.worker.seenAt).toLocaleString() : '없음'}</span>
              <span>queue failed: {health.queue.counts?.failed ?? 0}</span>
              <span>ocr failed: {health.queue.counts?.upload?.failed ?? 0}</span>
              <span>embed failed: {health.queue.counts?.embedding?.failed ?? 0}</span>
            </div>
          </CardContent>
        ) : null}
      </Card>

      <section className="grid gap-4 xl:grid-cols-4">
        <Card className="border-white/10 bg-card/90 shadow-xl shadow-black/20">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-2xl tracking-tight">
              <Settings2 className="size-5" />
              OCR 기본 모델
            </CardTitle>
            <CardDescription>검증 전에는 전체 모델 목록만 보이고, 검증 후 VLM 라벨이 붙습니다.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={probeVlmModels} disabled={loading || probing}>
                <SearchCheck className="mr-2 size-4" />
                {probing ? 'VLM 검증 중...' : 'VLM 검증 실행'}
              </Button>
              {settings?.ocrDefaultModel ? <Badge variant="secondary">현재: {settings.ocrDefaultModel}</Badge> : null}
            </div>
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">OCR 모델</p>
              <Select value={selectedModel} onValueChange={setSelectedModel} disabled={loading || models.length === 0}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder={loading ? '모델 불러오는 중...' : '모델 선택'} />
                </SelectTrigger>
                <SelectContent>
                  {models.map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.id}
                      {model.isVlm ? ' (VLM 모델)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button onClick={save} disabled={!selectedModel}>저장</Button>
          </CardContent>
        </Card>

        <Card className="border-white/10 bg-card/90 shadow-xl shadow-black/20">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-2xl tracking-tight">
              <WandSparkles className="size-5" />
              LLM 후처리 모델
            </CardTitle>
            <CardDescription>수식/Markdown 복구, 구조 정리 등 OCR 이후 LLM 작업에 사용할 모델입니다.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {settings?.llmDefaultModel ? <Badge variant="secondary">현재: {settings.llmDefaultModel}</Badge> : null}
            </div>
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">LLM 후처리 모델</p>
              <Select value={selectedLlmModel} onValueChange={setSelectedLlmModel} disabled={loading || models.length === 0}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder={loading ? '모델 불러오는 중...' : 'LLM 모델 선택'} />
                </SelectTrigger>
                <SelectContent>
                  {models.map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button onClick={saveLlmModel} disabled={!selectedLlmModel}>LLM 모델 저장</Button>
          </CardContent>
        </Card>

        <Card className="border-white/10 bg-card/90 shadow-xl shadow-black/20">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-2xl tracking-tight">
              <Cpu className="size-5" />
              임베딩 모델
            </CardTitle>
            <CardDescription>검색 인덱싱과 의미검색에 사용할 임베딩 모델입니다.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {settings?.embeddingModel ? <Badge variant="secondary">현재: {settings.embeddingModel}</Badge> : null}
            </div>
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">임베딩 모델</p>
              <Select value={selectedEmbeddingModel} onValueChange={setSelectedEmbeddingModel} disabled={loading || models.length === 0}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder={loading ? '모델 불러오는 중...' : '임베딩 모델 선택'} />
                </SelectTrigger>
                <SelectContent>
                  {models.map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button onClick={saveEmbeddingModel} disabled={!selectedEmbeddingModel}>임베딩 저장</Button>
          </CardContent>
        </Card>

        <Card className="border-white/10 bg-card/90 shadow-xl shadow-black/20">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-2xl tracking-tight">
              <Waypoints className="size-5" />
              전역 동시 요청 수
            </CardTitle>
            <CardDescription>API와 worker를 합친 모델 서버 동시 요청 수입니다. Redis 세마포어로 전역 적용됩니다.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">현재: {settings?.modelRequestConcurrency ?? 1}</Badge>
            </div>
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">동시 요청 수 (1~32)</p>
              <Input
                type="number"
                min={1}
                max={32}
                value={selectedConcurrency}
                onChange={(event) => setSelectedConcurrency(event.target.value)}
              />
            </div>
            <Button onClick={saveConcurrency}>동시 요청 수 저장</Button>
          </CardContent>
        </Card>
      </section>

      {loadError ? (
        <Card className="border-destructive/30 bg-destructive/10">
          <CardContent className="p-5 text-sm text-destructive">{loadError}</CardContent>
        </Card>
      ) : null}
      {message ? (
        <Card className="border-white/10 bg-white/6">
          <CardContent className="p-5 text-sm text-muted-foreground">{message}</CardContent>
        </Card>
      ) : null}
    </AppShell>
  );
}
