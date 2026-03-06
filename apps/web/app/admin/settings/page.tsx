'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Cpu, SearchCheck, Settings2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api';
import { getAccessToken, getUser } from '@/lib/auth';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { Badge } from '@book2md/ui/components/ui/badge';
import { Button } from '@book2md/ui/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@book2md/ui/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@book2md/ui/components/ui/select';


type User = { role: 'USER' | 'ADMIN' };
type Settings = { ocrDefaultModel: string | null; embeddingModel: string };
type ModelRow = { id: string; isVlm: boolean };

export default function AdminSettingsPage() {
  const router = useRouter();
  const [models, setModels] = useState<ModelRow[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEmbeddingModel, setSelectedEmbeddingModel] = useState('');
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
    const firstEmbedding = m.models.find((model) => model.id.toLowerCase().includes('embed'))?.id;
    setSelectedEmbeddingModel((prev) => prev || (s.embeddingModel ?? firstEmbedding ?? m.models[0]?.id ?? ''));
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
              <Button asChild variant="secondary">
                <Link href="/books">목록으로</Link>
              </Button>
            }
          />
        </CardHeader>
      </Card>

      <section className="grid gap-4 xl:grid-cols-2">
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
