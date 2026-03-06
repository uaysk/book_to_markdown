'use client';

import Link from 'next/link';
import { FormEvent, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { apiFetch, apiFetchBlob, apiUpload } from '../../../lib/api';
import { getAccessToken } from '../../../lib/auth';
import { MarkdownRenderer } from '../../components/markdown-renderer';

type Chapter = {
  id: string;
  chapterOrder: number;
  chapterType?: 'FRONT_MATTER' | 'BODY';
  title: string;
  markdown: string;
  markdownKey: string;
  hasContent?: boolean;
};
type Job = {
  id: string;
  status: string;
  processedPages: number;
  totalPages: number;
  failedPages: number;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
};
type JobPage = {
  id: string;
  pageOrder: number;
  sourcePath: string;
  imageKey?: string | null;
  text?: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
};
type LlmTask = {
  state: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  label: string;
  processed: number;
  total: number;
  message?: string;
  modelId?: string;
  updatedAt?: string;
};
type Book = {
  id: string;
  title: string;
  chapters?: Chapter[];
  uploadJobs?: Job[];
  fullDocument?: { markdown: string } | null;
  llmTasks?: {
    repair: LlmTask;
    restructure: LlmTask;
    restore: LlmTask;
  };
  repairRollbackAvailable?: boolean;
};

type SearchResult = { id: string; chapterTitle: string; content: string; score: number };

type UploadProgressState = {
  active: boolean;
  label: string;
  percent: number;
  loaded: number;
  total: number;
  fileCount: number;
};

function QueueImage({ path, alt }: { path: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const token = getAccessToken();
    if (!token) {
      setError('인증 토큰이 없습니다.');
      return;
    }

    let revokedUrl: string | null = null;
    let cancelled = false;
    setError(null);

    apiFetchBlob(path, token)
      .then((blob) => {
        if (cancelled) {
          return;
        }
        revokedUrl = URL.createObjectURL(blob);
        setSrc(revokedUrl);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '이미지 로드 실패');
        }
      });

    return () => {
      cancelled = true;
      if (revokedUrl) {
        URL.revokeObjectURL(revokedUrl);
      }
    };
  }, [path]);

  if (error) {
    return <p className="muted">{error}</p>;
  }

  if (!src) {
    return <p className="muted">이미지 불러오는 중...</p>;
  }

  return <img src={src} alt={alt} className="queue-image" />;
}

function ProgressBar({
  label,
  percent,
  meta
}: {
  label: string;
  percent: number;
  meta?: string;
}) {
  return (
    <div className="progress-shell" aria-label={label}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span>{label}</span>
        <span className="muted">{percent}%</span>
      </div>
      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${Math.max(0, Math.min(percent, 100))}%` }} />
      </div>
      {meta ? <p className="muted">{meta}</p> : null}
    </div>
  );
}

export default function BookDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [book, setBook] = useState<Book | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [imageFiles, setImageFiles] = useState<File[]>([]);
  const [query, setQuery] = useState('');
  const [searchMode, setSearchMode] = useState<'keyword' | 'semantic'>('keyword');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [jobActionLoading, setJobActionLoading] = useState<string | null>(null);
  const [expandedQueueJobs, setExpandedQueueJobs] = useState<Record<string, boolean>>({});
  const [pagesByJob, setPagesByJob] = useState<Record<string, JobPage[]>>({});
  const [optimisticJobStatus, setOptimisticJobStatus] = useState<Record<string, string>>({});
  const [jobFeedback, setJobFeedback] = useState<Record<string, string>>({});
  const [zipUpload, setZipUpload] = useState<UploadProgressState>({
    active: false,
    label: 'ZIP 업로드',
    percent: 0,
    loaded: 0,
    total: 0,
    fileCount: 0
  });
  const [restructureLoading, setRestructureLoading] = useState(false);
  const [restructureMessage, setRestructureMessage] = useState<string | null>(null);
  const [repairLoading, setRepairLoading] = useState(false);
  const [repairMessage, setRepairMessage] = useState<string | null>(null);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [restoreMessage, setRestoreMessage] = useState<string | null>(null);
  const [imageUpload, setImageUpload] = useState<UploadProgressState>({
    active: false,
    label: '이미지 업로드',
    percent: 0,
    loaded: 0,
    total: 0,
    fileCount: 0
  });

  const latestJob = book?.uploadJobs?.[0] ?? null;
  const chapters = book?.chapters ?? [];
  const frontMatterChapters = chapters.filter((chapter) => chapter.chapterType === 'FRONT_MATTER');
  const bodyChapters = chapters.filter((chapter) => chapter.chapterType !== 'FRONT_MATTER');
  const firstChapter = bodyChapters[0] ?? frontMatterChapters[0] ?? null;

  useEffect(() => {
    const token = getAccessToken();
    if (!token) {
      router.push('/login');
      return;
    }

    void loadBook(token);
    const timer = setInterval(() => {
      void loadBook(token);
    }, 1500);
    return () => clearInterval(timer);
  }, [id, router]);

  useEffect(() => {
    const token = getAccessToken();
    if (!token) return;

    const openedJobIds = Object.entries(expandedQueueJobs)
      .filter(([, opened]) => opened)
      .map(([jobId]) => jobId);
    if (openedJobIds.length === 0) return;

    openedJobIds.forEach((jobId) => {
      void loadJobPages(token, jobId);
    });
    const timer = setInterval(() => {
      openedJobIds.forEach((jobId) => {
        void loadJobPages(token, jobId);
      });
    }, 800);
    return () => clearInterval(timer);
  }, [expandedQueueJobs]);

  const activeUpload = zipUpload.active ? zipUpload : imageUpload.active ? imageUpload : null;
  const latestJobPercent = useMemo(() => {
    if (!latestJob || latestJob.totalPages === 0) {
      return 0;
    }
    return Math.round((latestJob.processedPages / latestJob.totalPages) * 100);
  }, [latestJob]);
  const repairTask = book?.llmTasks?.repair ?? null;
  const restructureTask = book?.llmTasks?.restructure ?? null;
  const restoreTask = book?.llmTasks?.restore ?? null;
  const anyLlmTaskRunning =
    repairTask?.state === 'RUNNING' || restructureTask?.state === 'RUNNING' || restoreTask?.state === 'RUNNING';

  function taskPercent(task: LlmTask | null) {
    if (!task || task.total <= 0) {
      return task?.state === 'COMPLETED' ? 100 : 0;
    }
    return Math.max(0, Math.min(100, Math.round((task.processed / task.total) * 100)));
  }

  async function loadBook(token: string) {
    try {
      const data = await apiFetch<Book>(`/books/${id}`, token);
      setBook(data);
      setOptimisticJobStatus((prev) => {
        const next = { ...prev };
        for (const job of data.uploadJobs ?? []) {
          if (next[job.id] === 'PAUSE_REQUESTED' && job.status === 'PAUSED') {
            delete next[job.id];
          }
          if (next[job.id] === 'CANCEL_REQUESTED' && job.status === 'CANCELED') {
            delete next[job.id];
          }
        }
        return next;
      });
      setJobFeedback((prev) => {
        const next = { ...prev };
        for (const job of data.uploadJobs ?? []) {
          if (['PAUSED', 'CANCELED', 'COMPLETED', 'PARTIAL_SUCCESS', 'FAILED'].includes(job.status)) {
            delete next[job.id];
          }
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '책 조회 실패');
    }
  }

  async function loadJobPages(token: string, jobId: string) {
    try {
      const pages = await apiFetch<JobPage[]>(`/books/${id}/jobs/${jobId}/pages`, token);
      setPagesByJob((prev) => ({ ...prev, [jobId]: pages }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '작업 페이지 조회 실패');
    }
  }

  async function uploadZip(event: FormEvent) {
    event.preventDefault();
    const token = getAccessToken();
    if (!token || !zipFile) return;

    const formData = new FormData();
    formData.append('file', zipFile);
    setZipUpload({
      active: true,
      label: 'ZIP 업로드',
      percent: 0,
      loaded: 0,
      total: zipFile.size,
      fileCount: 1
    });

    try {
      await apiUpload<{ jobId: string }>(`/books/${id}/uploads/zip`, token, formData, ({ loaded, total, percent }) => {
        setZipUpload({
          active: true,
          label: 'ZIP 업로드',
          percent,
          loaded,
          total,
          fileCount: 1
        });
      });
      setZipFile(null);
      setZipUpload((prev) => ({ ...prev, active: false, percent: 100 }));
      await loadBook(token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ZIP 업로드 실패');
      setZipUpload((prev) => ({ ...prev, active: false }));
    }
  }

  async function uploadImages(event: FormEvent) {
    event.preventDefault();
    const token = getAccessToken();
    if (!token || imageFiles.length === 0) return;

    const formData = new FormData();
    imageFiles.forEach((file) => formData.append('files', file));
    setImageUpload({
      active: true,
      label: '이미지 업로드',
      percent: 0,
      loaded: 0,
      total: imageFiles.reduce((sum, file) => sum + file.size, 0),
      fileCount: imageFiles.length
    });

    try {
      await apiUpload<{ jobId: string }>(`/books/${id}/uploads/images`, token, formData, ({ loaded, total, percent }) => {
        setImageUpload({
          active: true,
          label: '이미지 업로드',
          percent,
          loaded,
          total,
          fileCount: imageFiles.length
        });
      });
      setImageFiles([]);
      setImageUpload((prev) => ({ ...prev, active: false, percent: 100 }));
      await loadBook(token);
    } catch (err) {
      setError(err instanceof Error ? err.message : '이미지 업로드 실패');
      setImageUpload((prev) => ({ ...prev, active: false }));
    }
  }

  async function search() {
    const token = getAccessToken();
    if (!token || !query.trim()) return;

    const data = await apiFetch<SearchResult[]>(
      `/books/${id}/search?query=${encodeURIComponent(query)}&mode=${searchMode}`,
      token
    );
    setResults(data);
  }

  async function runStructureRebuild() {
    const token = getAccessToken();
    if (!token) return;

    setRestructureLoading(true);
    setRestructureMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; modelId: string; task?: LlmTask }>(
        `/books/${id}/restructure`,
        token,
        {
          method: 'POST'
        }
      );
      await loadBook(token);
      setRestructureMessage(result.task?.message ?? `LLM 구조 정리를 시작했습니다. 모델 ${result.modelId}`);
    } catch (err) {
      setRestructureMessage(err instanceof Error ? err.message : 'LLM 구조 정리 실패');
    } finally {
      setRestructureLoading(false);
    }
  }

  async function runMarkdownRepair() {
    const token = getAccessToken();
    if (!token) return;

    setRepairLoading(true);
    setRepairMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; modelId: string; task?: LlmTask }>(
        `/books/${id}/repair-markdown`,
        token,
        {
          method: 'POST'
        }
      );
      await loadBook(token);
      setRepairMessage(result.task?.message ?? `LLM 수식/Markdown 복구를 시작했습니다. 모델 ${result.modelId}`);
    } catch (err) {
      setRepairMessage(err instanceof Error ? err.message : 'LLM 수식/Markdown 복구 실패');
    } finally {
      setRepairLoading(false);
    }
  }

  async function restoreMarkdownRepair() {
    const token = getAccessToken();
    if (!token || !book?.repairRollbackAvailable) return;

    const ok = window.confirm('가장 최근의 LLM 수식/Markdown 복구 이전 상태로 되돌릴까요?');
    if (!ok) return;

    setRestoreLoading(true);
    setRestoreMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; task?: LlmTask }>(`/books/${id}/restore-markdown-repair`, token, {
        method: 'POST'
      });
      await loadBook(token);
      setRestoreMessage(result.task?.message ?? '복원 작업을 시작했습니다.');
    } catch (err) {
      setRestoreMessage(err instanceof Error ? err.message : '복원 실패');
    } finally {
      setRestoreLoading(false);
    }
  }

  async function removeBook() {
    const token = getAccessToken();
    if (!token || !book || deleting) return;
    const ok = window.confirm(`'${book.title}' 책을 삭제할까요? 이 작업은 되돌릴 수 없습니다.`);
    if (!ok) return;

    setDeleting(true);
    try {
      await apiFetch<{ deleted: boolean; id: string }>(`/books/${book.id}`, token, {
        method: 'DELETE'
      });
      router.push('/books');
    } catch (err) {
      setError(err instanceof Error ? err.message : '책 삭제 실패');
      setDeleting(false);
    }
  }

  async function runJobAction(jobId: string, action: 'pause' | 'cancel' | 'restart' | 'delete') {
    const token = getAccessToken();
    if (!token || !book) return;

    const needConfirm =
      action === 'delete'
        ? '이 작업을 삭제할까요? 연결된 이미지/Markdown 산출물도 함께 삭제됩니다.'
        : action === 'cancel'
          ? '이 작업을 취소할까요?'
          : action === 'restart'
            ? '이 작업을 재시작할까요?'
            : '이 작업을 일시정지할까요?';
    if (!window.confirm(needConfirm)) return;

    const previousStatus = optimisticJobStatus[jobId];
    const nextStatus =
      action === 'pause'
        ? 'PAUSE_REQUESTED'
        : action === 'cancel'
          ? 'CANCEL_REQUESTED'
          : action === 'restart'
            ? 'RESTARTING'
            : 'DELETING';

    setJobActionLoading(`${action}:${jobId}`);
    setOptimisticJobStatus((prev) => ({ ...prev, [jobId]: nextStatus }));
    setJobFeedback((prev) => ({
      ...prev,
      [jobId]:
        action === 'pause'
          ? '일시정지 요청 전송됨'
          : action === 'cancel'
            ? '취소 요청 전송됨'
            : action === 'restart'
              ? '재시작 요청 전송됨'
              : '삭제 진행 중'
    }));

    try {
      const method = action === 'delete' ? 'DELETE' : 'POST';
      await apiFetch(`/books/${book.id}/jobs/${jobId}/${action === 'delete' ? '' : action}`.replace(/\/$/, ''), token, {
        method
      });

      if (action === 'delete') {
        setBook((prev) =>
          prev
            ? {
                ...prev,
                uploadJobs: (prev.uploadJobs ?? []).filter((job) => job.id !== jobId)
              }
            : prev
        );
        setPagesByJob((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
        setExpandedQueueJobs((prev) => ({ ...prev, [jobId]: false }));
        setOptimisticJobStatus((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
        setJobFeedback((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
      } else {
        await loadBook(token);
        if (expandedQueueJobs[jobId]) {
          await loadJobPages(token, jobId);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `작업 ${action} 실패`);
      setOptimisticJobStatus((prev) => {
        const next = { ...prev };
        if (previousStatus) {
          next[jobId] = previousStatus;
        } else {
          delete next[jobId];
        }
        return next;
      });
      setJobFeedback((prev) => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    } finally {
      setJobActionLoading(null);
    }
  }

  function toggleQueue(jobId: string) {
    const token = getAccessToken();
    if (!token) return;
    const nextOpened = !expandedQueueJobs[jobId];
    setExpandedQueueJobs((prev) => ({ ...prev, [jobId]: nextOpened }));
    if (nextOpened) {
      void loadJobPages(token, jobId);
    }
  }

  if (!book) {
    return <main className="container">{error ? <section className="card muted">{error}</section> : null}</main>;
  }

  return (
    <main className="container">
      <section className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div>
            <p className="eyebrow">Book Workspace</p>
            <h1 style={{ marginBottom: 4 }}>{book.title}</h1>
            {latestJob && (
              <p className="muted">
                진행률: {(optimisticJobStatus[latestJob.id] ?? latestJob.status)} ({latestJob.processedPages}/
                {latestJob.totalPages}, 실패 {latestJob.failedPages})
              </p>
            )}
          </div>
          <div className="row">
            <Link href="/books">
              <button className="secondary" type="button">
                목록으로
              </button>
            </Link>
            <button
              className="secondary"
              type="button"
              onClick={removeBook}
              disabled={deleting}
              style={{ color: '#ff9b9b' }}
            >
              {deleting ? '삭제 중...' : '책 삭제'}
            </button>
          </div>
        </div>
        {latestJob ? (
          <div style={{ marginTop: 16 }}>
            <ProgressBar
              label="OCR 작업 진행"
              percent={latestJobPercent}
              meta={`${latestJob.processedPages}/${latestJob.totalPages} 페이지 처리`}
            />
          </div>
        ) : null}
      </section>

      {error && <section className="card muted">{error}</section>}

      {activeUpload ? (
        <section className="card">
          <p className="eyebrow">Upload Flow</p>
          <h2 style={{ marginTop: 0 }}>업로드 진행 중</h2>
          <ProgressBar
            label={activeUpload.label}
            percent={activeUpload.percent}
            meta={`${activeUpload.fileCount}개 파일 / ${(activeUpload.loaded / 1024 / 1024).toFixed(1)}MB / ${(
              activeUpload.total / 1024 / 1024
            ).toFixed(1)}MB`}
          />
        </section>
      ) : null}

      <section className="grid two">
        <form className="card" onSubmit={uploadZip}>
          <h2>ZIP 업로드</h2>
          <input type="file" accept=".zip" onChange={(e) => setZipFile(e.target.files?.[0] ?? null)} />
          {zipFile ? <p className="muted">{zipFile.name}</p> : null}
          <button style={{ marginTop: 10 }} type="submit" disabled={zipUpload.active}>
            {zipUpload.active ? '업로드 중...' : '업로드'}
          </button>
        </form>

        <form className="card" onSubmit={uploadImages}>
          <h2>다중 이미지 업로드</h2>
          <input
            type="file"
            accept="image/*"
            multiple
            onChange={(e) => setImageFiles(Array.from(e.target.files ?? []))}
          />
          {imageFiles.length > 0 ? <p className="muted">{imageFiles.length}개 파일 선택됨</p> : null}
          <button style={{ marginTop: 10 }} type="submit" disabled={imageUpload.active}>
            {imageUpload.active ? '업로드 중...' : '업로드'}
          </button>
        </form>
      </section>

      <section className="card">
        <h2>검색</h2>
        <div className="row">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="검색어" />
          <select value={searchMode} onChange={(e) => setSearchMode(e.target.value as 'keyword' | 'semantic')}>
            <option value="keyword">키워드</option>
            <option value="semantic">의미검색</option>
          </select>
          <button type="button" onClick={search}>
            검색
          </button>
        </div>
        <div className="grid" style={{ marginTop: 12 }}>
          {results.map((result) => (
            <article key={result.id} className="card" style={{ marginBottom: 0 }}>
              <strong>{result.chapterTitle}</strong>
              <p style={{ margin: '8px 0' }}>{result.content.slice(0, 240)}</p>
              <p className="muted">score: {result.score.toFixed(4)}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="card">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <div>
            <p className="eyebrow">Reading Flow</p>
            <h2 style={{ marginTop: 0 }}>챕터 목차</h2>
          </div>
          <div className="row">
            <button
              type="button"
              className="secondary"
              onClick={runMarkdownRepair}
              disabled={repairLoading || anyLlmTaskRunning}
            >
              {repairLoading || repairTask?.state === 'RUNNING' ? 'LLM 수식 복구 중...' : 'LLM 수식/Markdown 복구 실행'}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={restoreMarkdownRepair}
              disabled={restoreLoading || anyLlmTaskRunning || !book?.repairRollbackAvailable}
            >
              {restoreLoading || restoreTask?.state === 'RUNNING' ? '복구 이전 상태로 되돌리는 중...' : 'LaTeX 복구 이전으로 되돌리기'}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={runStructureRebuild}
              disabled={restructureLoading || anyLlmTaskRunning}
            >
              {restructureLoading || restructureTask?.state === 'RUNNING' ? 'LLM 구조 정리 중...' : 'LLM 구조 정리 실행'}
            </button>
            {firstChapter ? (
              <Link href={`/books/${book.id}/chapters/${firstChapter.chapterOrder}`}>
                <button type="button">첫 챕터 열기</button>
              </Link>
            ) : null}
          </div>
        </div>
        <p className="muted">
          챕터 재구성과 수식 복구는 자동이 아니라 수동 실행입니다. 이전 OCR에 사용한 같은 모델을 그대로 사용합니다.
        </p>
        {repairTask && repairTask.state !== 'IDLE' ? (
          <ProgressBar
            label={`수식/Markdown 복구: ${repairTask.label}`}
            percent={taskPercent(repairTask)}
            meta={`${repairTask.processed}/${Math.max(repairTask.total, 1)} ${repairTask.message ?? ''}`.trim()}
          />
        ) : null}
        {restoreTask && restoreTask.state !== 'IDLE' ? (
          <ProgressBar
            label={`복원: ${restoreTask.label}`}
            percent={taskPercent(restoreTask)}
            meta={`${restoreTask.processed}/${Math.max(restoreTask.total, 1)} ${restoreTask.message ?? ''}`.trim()}
          />
        ) : null}
        {restructureTask && restructureTask.state !== 'IDLE' ? (
          <ProgressBar
            label={`구조 정리: ${restructureTask.label}`}
            percent={taskPercent(restructureTask)}
            meta={`${restructureTask.processed}/${Math.max(restructureTask.total, 1)} ${restructureTask.message ?? ''}`.trim()}
          />
        ) : null}
        {repairMessage ? <p className="muted">{repairMessage}</p> : null}
        {restoreMessage ? <p className="muted">{restoreMessage}</p> : null}
        {restructureMessage ? <p className="muted">{restructureMessage}</p> : null}
        {frontMatterChapters.length > 0 ? (
          <>
            <p className="eyebrow" style={{ marginTop: 18 }}>Front Matter</p>
            <div className="chapter-list">
              {frontMatterChapters.map((chapter) => (
                <Link key={chapter.id} href={`/books/${book.id}/chapters/${chapter.chapterOrder}`} className="chapter-link">
                  <span className="chapter-index">{String(chapter.chapterOrder).padStart(2, '0')}</span>
                  <span>
                    {chapter.title}
                    {chapter.hasContent === false ? ' · OCR 누락' : ''}
                  </span>
                </Link>
              ))}
            </div>
          </>
        ) : null}
        {bodyChapters.length > 0 ? (
          <>
            <p className="eyebrow" style={{ marginTop: 18 }}>Body</p>
            <div className="chapter-list">
              {bodyChapters.map((chapter) => (
                <Link key={chapter.id} href={`/books/${book.id}/chapters/${chapter.chapterOrder}`} className="chapter-link">
                  <span className="chapter-index">{String(chapter.chapterOrder).padStart(2, '0')}</span>
                  <span>
                    {chapter.title}
                    {chapter.hasContent === false ? ' · OCR 누락' : ''}
                  </span>
                </Link>
              ))}
            </div>
          </>
        ) : null}
        {chapters.length === 0 && <p className="muted">아직 생성된 챕터가 없습니다.</p>}
      </section>

      <section className="card">
        <p className="eyebrow">Pipeline</p>
        <h2 style={{ marginTop: 0 }}>업로드 작업 목록</h2>
        <div className="grid">
          {(book.uploadJobs ?? []).map((job) => {
            const effectiveStatus = optimisticJobStatus[job.id] ?? job.status;
            const isBusy = jobActionLoading !== null;
            const percent = job.totalPages > 0 ? Math.round((job.processedPages / job.totalPages) * 100) : 0;
            return (
              <article key={job.id} className="card" style={{ marginBottom: 0 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>{job.id}</strong>
                  <span className="muted">
                    {effectiveStatus} ({job.processedPages}/{job.totalPages}, 실패 {job.failedPages})
                  </span>
                </div>
                <ProgressBar label="작업 진행률" percent={percent} meta={jobFeedback[job.id]} />
                <p className="muted">
                  생성: {new Date(job.createdAt).toLocaleString()}
                  {job.startedAt ? ` / 시작: ${new Date(job.startedAt).toLocaleString()}` : ''}
                  {job.finishedAt ? ` / 종료: ${new Date(job.finishedAt).toLocaleString()}` : ''}
                </p>
                <div className="row">
                  <button
                    className="secondary"
                    type="button"
                    disabled={isBusy || !['PENDING', 'PROCESSING'].includes(effectiveStatus)}
                    onClick={() => runJobAction(job.id, 'pause')}
                  >
                    일시정지
                  </button>
                  <button
                    className="secondary"
                    type="button"
                    disabled={isBusy || ['COMPLETED', 'PARTIAL_SUCCESS', 'CANCELED', 'CANCEL_REQUESTED'].includes(effectiveStatus)}
                    onClick={() => runJobAction(job.id, 'cancel')}
                  >
                    취소
                  </button>
                  <button
                    className="secondary"
                    type="button"
                    disabled={isBusy || ['PENDING', 'PROCESSING', 'PAUSE_REQUESTED', 'CANCEL_REQUESTED'].includes(effectiveStatus)}
                    onClick={() => runJobAction(job.id, 'restart')}
                  >
                    재시작
                  </button>
                  <button
                    className="secondary"
                    type="button"
                    disabled={isBusy || ['PROCESSING', 'PAUSE_REQUESTED', 'CANCEL_REQUESTED', 'DELETING'].includes(effectiveStatus)}
                    style={{ color: '#ff9b9b' }}
                    onClick={() => runJobAction(job.id, 'delete')}
                  >
                    삭제
                  </button>
                  <button className="secondary" type="button" onClick={() => toggleQueue(job.id)} disabled={isBusy}>
                    {expandedQueueJobs[job.id] ? '실시간 OCR 큐 접기' : '실시간 OCR 큐 펼치기'}
                  </button>
                </div>
                {expandedQueueJobs[job.id] && (
                  <div className="grid" style={{ marginTop: 10 }}>
                    {(pagesByJob[job.id] ?? []).map((page) => (
                      <article key={page.id} className="card" style={{ marginBottom: 0 }}>
                        <p className="muted" style={{ marginTop: 0 }}>
                          #{page.pageOrder} {page.sourcePath} [{page.status}]
                        </p>
                        {page.imageKey ? (
                          <QueueImage
                            path={`/books/${book.id}/jobs/${job.id}/pages/${page.pageOrder}/image`}
                            alt={`page-${page.pageOrder}`}
                          />
                        ) : (
                          <p className="muted">이미지 준비 중...</p>
                        )}
                        <div className="ocr-preview">
                          <MarkdownRenderer
                            markdown={
                              page.status === 'PROCESSING'
                                ? `${page.text?.trim() ?? ''}\n\n_실시간 스트리밍 중..._`
                                : page.text?.trim()
                                  ? page.text
                                  : 'OCR 대기 중...'
                            }
                          />
                        </div>
                      </article>
                    ))}
                    {(pagesByJob[job.id] ?? []).length === 0 && <p className="muted">아직 페이지가 준비되지 않았습니다.</p>}
                  </div>
                )}
              </article>
            );
          })}
          {(book.uploadJobs ?? []).length === 0 && <p className="muted">등록된 작업이 없습니다.</p>}
        </div>
      </section>
    </main>
  );
}
