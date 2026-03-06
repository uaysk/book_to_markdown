'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { apiFetch } from '../../../lib/api';
import { getAccessToken, getUser } from '../../../lib/auth';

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
    await apiFetch<{ ocrDefaultModel: string }>('/admin/system/settings/ocr-model', token, {
      method: 'PUT',
      body: JSON.stringify({ modelId: selectedModel })
    });
    setMessage('저장 완료');
  }

  async function saveEmbeddingModel() {
    const token = getAccessToken();
    if (!token || !selectedEmbeddingModel) return;
    await apiFetch<{ embeddingModel: string }>('/admin/system/settings/embedding-model', token, {
      method: 'PUT',
      body: JSON.stringify({ modelId: selectedEmbeddingModel })
    });
    setSettings((prev) => (prev ? { ...prev, embeddingModel: selectedEmbeddingModel } : prev));
    setMessage('임베딩 모델 저장 완료');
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
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'VLM 검증 실패');
    } finally {
      setProbing(false);
    }
  }

  return (
    <main className="container">
      <section className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h1 style={{ marginBottom: 0 }}>Admin 시스템 설정</h1>
          <Link href="/books">
            <button className="secondary" type="button">
              목록으로
            </button>
          </Link>
        </div>
      </section>

      <section className="card">
        <h2>OCR 기본 모델</h2>
        <div className="row" style={{ marginBottom: 12 }}>
          <button className="secondary" type="button" onClick={probeVlmModels} disabled={loading || probing}>
            {probing ? 'VLM 검증 중...' : 'VLM 검증 실행'}
          </button>
          <p className="muted">기본 목록은 전체 모델만 표시하고, 검증 후에만 VLM 라벨이 붙습니다.</p>
        </div>
        <select value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)} disabled={loading}>
          {loading && <option value="">모델 불러오는 중...</option>}
          {!loading && models.length === 0 && <option value="">사용 가능한 모델 없음</option>}
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.id}
              {model.isVlm ? ' (VLM 모델)' : ''}
            </option>
          ))}
        </select>
        <button style={{ marginTop: 10 }} onClick={save} type="button" disabled={!selectedModel}>
          저장
        </button>
        {loadError && <p className="muted">{loadError}</p>}
        <p className="muted">현재 기본 모델: {settings?.ocrDefaultModel ?? '(미설정)'}</p>
        {message && <p className="muted">{message}</p>}
      </section>

      <section className="card">
        <h2>임베딩 모델</h2>
        <select
          value={selectedEmbeddingModel}
          onChange={(e) => setSelectedEmbeddingModel(e.target.value)}
          disabled={loading}
        >
          {loading && <option value="">모델 불러오는 중...</option>}
          {!loading && models.length === 0 && <option value="">사용 가능한 모델 없음</option>}
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.id}
            </option>
          ))}
        </select>
        <button style={{ marginTop: 10 }} onClick={saveEmbeddingModel} type="button" disabled={!selectedEmbeddingModel}>
          임베딩 저장
        </button>
        <p className="muted">현재 임베딩 모델: {settings?.embeddingModel ?? '-'}</p>
      </section>
    </main>
  );
}
