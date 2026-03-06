'use client';

import { FormEvent, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FileArchive,
  ImagePlus,
  Pause,
  Play,
  RefreshCcw,
  Search,
  Trash2,
  WandSparkles,
  RotateCcw,
  PanelBottomOpen
} from 'lucide-react';
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, Tabs, TabsList, TabsTrigger, toast } from '@book2md/ui';
import { apiFetch, apiFetchBlob, apiUpload } from '@/lib/api';
import { getAccessToken } from '@/lib/auth';
import { AppShell, SectionHeading } from '@/app/components/app-shell';
import { ConfirmDialog } from '@/app/components/confirm-dialog';
import { MarkdownRenderer } from '@/app/components/markdown-renderer';
import { NavButton, useSafeNavigate } from '@/app/components/nav-button';
import { ProgressRow } from '@/app/components/progress-row';
import { StatusBadge } from '@/app/components/status-badge';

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
  latestRecovery?: {
    at: string;
    errorCode?: string;
    fromStatus?: string;
  } | null;
  failureReasons?: Array<{
    pageOrder: number | null;
    sourcePath: string | null;
    reason: string;
  }>;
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
type RepairPage = {
  pageId: string;
  pageOrder: number;
  sourcePath: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED';
  attempt: number;
  maxAttempts: number;
  message?: string;
  streamText?: string;
  updatedAt?: string;
};
type LlmTask = {
  state: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELED';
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

type BodyChapterGroup = {
  majorTitle: string;
  chapters: Array<Chapter & { subTitle: string }>;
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

type JobAction = 'halt' | 'restart' | 'delete';

type ConfirmState = {
  title: string;
  description: string;
  confirmLabel: string;
  confirmVariant?: 'default' | 'secondary' | 'destructive' | 'outline';
  action: () => Promise<void>;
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
        if (cancelled) return;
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
      if (revokedUrl) URL.revokeObjectURL(revokedUrl);
    };
  }, [path]);

  if (error) {
    return <p className="text-sm text-destructive">{error}</p>;
  }

  if (!src) {
    return <p className="text-sm text-muted-foreground">이미지 불러오는 중...</p>;
  }

  return <img src={src} alt={alt} className="queue-image" />;
}

function ChapterLink({ bookId, chapter }: { bookId: string; chapter: Chapter }) {
  const navigate = useSafeNavigate();
  const href = `/books/${bookId}/chapters/${chapter.chapterOrder}`;

  function navigateToChapter() {
    navigate(href);
  }

  return (
    <button
      type="button"
      onClick={navigateToChapter}
      className="flex w-full items-start gap-3 rounded-2xl border border-white/8 bg-white/4 px-3 py-3 text-left hover:bg-white/7"
    >
      <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-white/8 text-xs font-medium text-foreground">
        {String(chapter.chapterOrder).padStart(2, '0')}
      </div>
      <div className="min-w-0 space-y-1">
        <p className="truncate text-sm font-medium text-foreground">{chapter.title}</p>
        {chapter.hasContent === false ? <p className="text-xs text-amber-200">OCR 누락</p> : null}
      </div>
    </button>
  );
}

function splitChapterTitle(title: string) {
  const [majorTitle, ...rest] = title.split(' / ');
  return {
    majorTitle: (majorTitle ?? title).trim(),
    subTitle: (rest.join(' / ') || majorTitle || title).trim()
  };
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
  const [activeQueueJobId, setActiveQueueJobId] = useState<string | null>(null);
  const [pagesByJob, setPagesByJob] = useState<Record<string, JobPage[]>>({});
  const [repairSheetOpen, setRepairSheetOpen] = useState(false);
  const [repairPages, setRepairPages] = useState<RepairPage[]>([]);
  const [optimisticJobStatus, setOptimisticJobStatus] = useState<Record<string, string>>({});
  const [jobFeedback, setJobFeedback] = useState<Record<string, string>>({});
  const [visibleQueueImages, setVisibleQueueImages] = useState<Record<string, boolean>>({});
  const [visibleQueueOutputs, setVisibleQueueOutputs] = useState<Record<string, boolean>>({});
  const [seenRecoveryToasts, setSeenRecoveryToasts] = useState<Record<string, string>>({});
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);
  const [zipUpload, setZipUpload] = useState<UploadProgressState>({ active: false, label: 'ZIP 업로드', percent: 0, loaded: 0, total: 0, fileCount: 0 });
  const [restructureLoading, setRestructureLoading] = useState(false);
  const [restructureMessage, setRestructureMessage] = useState<string | null>(null);
  const [repairLoading, setRepairLoading] = useState(false);
  const [repairStopping, setRepairStopping] = useState(false);
  const [repairMessage, setRepairMessage] = useState<string | null>(null);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [restoreMessage, setRestoreMessage] = useState<string | null>(null);
  const [imageUpload, setImageUpload] = useState<UploadProgressState>({ active: false, label: '이미지 업로드', percent: 0, loaded: 0, total: 0, fileCount: 0 });
  const [expandedMajors, setExpandedMajors] = useState<Record<string, boolean>>({});

  const latestJob = book?.uploadJobs?.[0] ?? null;
  const chapters = book?.chapters ?? [];
  const frontMatterChapters = useMemo(
    () => chapters.filter((chapter) => chapter.chapterType === 'FRONT_MATTER'),
    [chapters]
  );
  const bodyChapters = useMemo(
    () => chapters.filter((chapter) => chapter.chapterType !== 'FRONT_MATTER'),
    [chapters]
  );
  const bodyChapterGroups = useMemo<BodyChapterGroup[]>(() => {
    const groups = new Map<string, BodyChapterGroup>();
    for (const chapter of bodyChapters) {
      const { majorTitle, subTitle } = splitChapterTitle(chapter.title);
      const existing = groups.get(majorTitle);
      if (existing) {
        existing.chapters.push({ ...chapter, subTitle });
        continue;
      }
      groups.set(majorTitle, {
        majorTitle,
        chapters: [{ ...chapter, subTitle }]
      });
    }
    return [...groups.values()];
  }, [bodyChapters]);
  const firstChapter = bodyChapters[0] ?? frontMatterChapters[0] ?? null;
  const activeQueueJob = (book?.uploadJobs ?? []).find((job) => job.id === activeQueueJobId) ?? null;
  const repairTask = book?.llmTasks?.repair ?? null;
  const restructureTask = book?.llmTasks?.restructure ?? null;
  const restoreTask = book?.llmTasks?.restore ?? null;
  const anyLlmTaskRunning = repairTask?.state === 'RUNNING' || restructureTask?.state === 'RUNNING' || restoreTask?.state === 'RUNNING';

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

    if (!activeQueueJobId) return;

    void loadJobPages(token, activeQueueJobId);
    const timer = setInterval(() => {
      void loadJobPages(token, activeQueueJobId);
    }, 800);
    return () => clearInterval(timer);
  }, [activeQueueJobId]);

  useEffect(() => {
    const token = getAccessToken();
    if (!token || !repairSheetOpen) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;

    const poll = async () => {
      if (cancelled || inFlight) {
        return;
      }
      inFlight = true;
      try {
        await loadRepairPages(token);
      } finally {
        inFlight = false;
        if (!cancelled) {
          const delay = repairTask?.state === 'RUNNING' ? 120 : 800;
          timer = setTimeout(() => {
            void poll();
          }, delay);
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [repairSheetOpen, id, repairTask?.state]);

  useEffect(() => {
    setVisibleQueueImages({});
    setVisibleQueueOutputs({});
  }, [activeQueueJobId]);

  useEffect(() => {
    setExpandedMajors((prev) => {
      const next: Record<string, boolean> = {};
      for (const group of bodyChapterGroups) {
        next[group.majorTitle] = prev[group.majorTitle] ?? group === bodyChapterGroups[0];
      }
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      const unchanged =
        prevKeys.length === nextKeys.length &&
        nextKeys.every((key) => prev[key] === next[key]);
      return unchanged ? prev : next;
    });
  }, [bodyChapterGroups]);

  useEffect(() => {
    if (!book?.uploadJobs?.length) return;

    const unseen = book.uploadJobs.filter((job) => {
      const at = job.latestRecovery?.at;
      return at && seenRecoveryToasts[job.id] !== at;
    });

    if (unseen.length === 0) {
      return;
    }

    for (const job of unseen) {
      toast.warning(`작업 ${job.id.slice(0, 8)} 자동 복구됨`, {
        description: `${job.latestRecovery?.fromStatus ?? 'PROCESSING'} 상태가 ${job.latestRecovery?.errorCode ?? 'WORKER_RECOVERY_STALE'}로 정리되었습니다.`
      });
    }

    setSeenRecoveryToasts((prev) => {
      const next = { ...prev };
      for (const job of unseen) {
        if (job.latestRecovery?.at) {
          next[job.id] = job.latestRecovery.at;
        }
      }
      return next;
    });
  }, [book?.uploadJobs, seenRecoveryToasts]);

  const activeUpload = zipUpload.active ? zipUpload : imageUpload.active ? imageUpload : null;
  const latestJobPercent = useMemo(() => {
    if (!latestJob || latestJob.totalPages === 0) return 0;
    return Math.round((latestJob.processedPages / latestJob.totalPages) * 100);
  }, [latestJob]);

  function taskPercent(task: LlmTask | null) {
    if (!task || task.total <= 0) {
      return task?.state === 'COMPLETED' ? 100 : 0;
    }
    return Math.max(0, Math.min(100, Math.round((task.processed / task.total) * 100)));
  }

  function showError(message: string) {
    setError(message);
    toast.error(message);
  }

  function requestConfirmation(state: ConfirmState) {
    setConfirmState(state);
  }

  async function handleConfirm() {
    if (!confirmState || confirmPending) return;
    setConfirmPending(true);
    try {
      await confirmState.action();
      setConfirmState(null);
    } finally {
      setConfirmPending(false);
    }
  }

  async function loadBook(token: string) {
    try {
      const data = await apiFetch<Book>(`/books/${id}`, token);
      setBook(data);
      if (activeQueueJobId && !(data.uploadJobs ?? []).some((job) => job.id === activeQueueJobId)) {
        setActiveQueueJobId(null);
      }
      setOptimisticJobStatus((prev) => {
        const next = { ...prev };
        for (const job of data.uploadJobs ?? []) {
          if (next[job.id] === 'HALT_REQUESTED' && job.status === 'PAUSED') delete next[job.id];
          if (next[job.id] === 'RESTARTING' && ['PENDING', 'PROCESSING', 'PAUSED', 'PARTIAL_SUCCESS', 'FAILED', 'CANCELED'].includes(job.status)) delete next[job.id];
        }
        return next;
      });
      setJobFeedback((prev) => {
        const next = { ...prev };
        for (const job of data.uploadJobs ?? []) {
          if (['PAUSED', 'CANCELED', 'COMPLETED', 'PARTIAL_SUCCESS', 'FAILED'].includes(job.status)) delete next[job.id];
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

  async function loadRepairPages(token: string) {
    try {
      const pages = await apiFetch<RepairPage[]>(`/books/${id}/repair-pages`, token);
      setRepairPages(pages);
    } catch (err) {
      setError(err instanceof Error ? err.message : '복구 페이지 조회 실패');
    }
  }

  async function uploadZip(event: FormEvent) {
    event.preventDefault();
    const token = getAccessToken();
    if (!token || !zipFile) return;

    const formData = new FormData();
    formData.append('file', zipFile);
    setZipUpload({ active: true, label: 'ZIP 업로드', percent: 0, loaded: 0, total: zipFile.size, fileCount: 1 });

    try {
      await apiUpload<{ jobId: string }>(`/books/${id}/uploads/zip`, token, formData, ({ loaded, total, percent }) => {
        setZipUpload({ active: true, label: 'ZIP 업로드', percent, loaded, total, fileCount: 1 });
      });
      setZipFile(null);
      setZipUpload((prev) => ({ ...prev, active: false, percent: 100 }));
      await loadBook(token);
      toast.success('ZIP 업로드 완료');
    } catch (err) {
      showError(err instanceof Error ? err.message : 'ZIP 업로드 실패');
      setZipUpload((prev) => ({ ...prev, active: false }));
    }
  }

  async function uploadImages(event: FormEvent) {
    event.preventDefault();
    const token = getAccessToken();
    if (!token || imageFiles.length === 0) return;

    const formData = new FormData();
    imageFiles.forEach((file) => formData.append('files', file));
    setImageUpload({ active: true, label: '이미지 업로드', percent: 0, loaded: 0, total: imageFiles.reduce((sum, file) => sum + file.size, 0), fileCount: imageFiles.length });

    try {
      await apiUpload<{ jobId: string }>(`/books/${id}/uploads/images`, token, formData, ({ loaded, total, percent }) => {
        setImageUpload({ active: true, label: '이미지 업로드', percent, loaded, total, fileCount: imageFiles.length });
      });
      setImageFiles([]);
      setImageUpload((prev) => ({ ...prev, active: false, percent: 100 }));
      await loadBook(token);
      toast.success(`${imageFiles.length}개 이미지 업로드 완료`);
    } catch (err) {
      showError(err instanceof Error ? err.message : '이미지 업로드 실패');
      setImageUpload((prev) => ({ ...prev, active: false }));
    }
  }

  async function search() {
    const token = getAccessToken();
    if (!token || !query.trim()) return;

    try {
      const data = await apiFetch<SearchResult[]>(`/books/${id}/search?query=${encodeURIComponent(query)}&mode=${searchMode}`, token);
      setResults(data);
      toast.success(`${data.length}개 결과`);
    } catch (err) {
      showError(err instanceof Error ? err.message : '검색 실패');
    }
  }

  async function runStructureRebuild() {
    const token = getAccessToken();
    if (!token) return;

    setRestructureLoading(true);
    setRestructureMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; modelId: string; task?: LlmTask }>(`/books/${id}/restructure`, token, { method: 'POST' });
      await loadBook(token);
      const message = result.task?.message ?? `LLM 구조 정리를 시작했습니다. 모델 ${result.modelId}`;
      setRestructureMessage(message);
      toast.success(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'LLM 구조 정리 실패';
      setRestructureMessage(message);
      toast.error(message);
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
      const result = await apiFetch<{ accepted: boolean; modelId: string; task?: LlmTask }>(`/books/${id}/repair-markdown`, token, { method: 'POST' });
      await loadBook(token);
      await loadRepairPages(token);
      setRepairSheetOpen(true);
      const message = result.task?.message ?? `LLM 수식/Markdown 복구를 시작했습니다. 모델 ${result.modelId}`;
      setRepairMessage(message);
      toast.success(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'LLM 수식/Markdown 복구 실패';
      setRepairMessage(message);
      toast.error(message);
    } finally {
      setRepairLoading(false);
    }
  }

  async function stopMarkdownRepair() {
    const token = getAccessToken();
    if (!token) return;

    setRepairStopping(true);
    try {
      const result = await apiFetch<{ accepted: boolean; task?: LlmTask }>(`/books/${id}/repair-markdown/stop`, token, { method: 'POST' });
      await loadBook(token);
      await loadRepairPages(token);
      const message = result.task?.message ?? '복구 작업 중단 요청을 전송했습니다.';
      setRepairMessage(message);
      toast.success(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : '복구 중단 실패';
      setRepairMessage(message);
      toast.error(message);
    } finally {
      setRepairStopping(false);
    }
  }

  async function restoreMarkdownRepair() {
    const token = getAccessToken();
    if (!token || !book?.repairRollbackAvailable) return;

    setRestoreLoading(true);
    setRestoreMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; task?: LlmTask }>(`/books/${id}/restore-markdown-repair`, token, { method: 'POST' });
      await loadBook(token);
      const message = result.task?.message ?? '복원 작업을 시작했습니다.';
      setRestoreMessage(message);
      toast.success(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : '복원 실패';
      setRestoreMessage(message);
      toast.error(message);
    } finally {
      setRestoreLoading(false);
    }
  }

  async function removeBook() {
    const token = getAccessToken();
    if (!token || !book || deleting) return;

    setDeleting(true);
    try {
      await apiFetch<{ deleted: boolean; id: string }>(`/books/${book.id}`, token, { method: 'DELETE' });
      toast.success(`'${book.title}' 책 삭제 완료`);
      router.push('/books');
    } catch (err) {
      showError(err instanceof Error ? err.message : '책 삭제 실패');
      setDeleting(false);
    }
  }

  async function runJobAction(jobId: string, action: JobAction) {
    const token = getAccessToken();
    if (!token || !book) return;

    const previousStatus = optimisticJobStatus[jobId];
    const nextStatus = action === 'halt' ? 'HALT_REQUESTED' : action === 'restart' ? 'RESTARTING' : 'DELETING';

    setJobActionLoading(`${action}:${jobId}`);
    setOptimisticJobStatus((prev) => ({ ...prev, [jobId]: nextStatus }));
    setJobFeedback((prev) => ({
      ...prev,
      [jobId]: action === 'halt' ? '중단 요청 전송됨' : action === 'restart' ? '이어받기 요청 전송됨' : '삭제 진행 중'
    }));

    try {
      const method = action === 'delete' ? 'DELETE' : 'POST';
      const endpoint = action === 'halt' ? 'pause' : action;
      await apiFetch(`/books/${book.id}/jobs/${jobId}/${action === 'delete' ? '' : endpoint}`.replace(/\/$/, ''), token, { method });

      if (action === 'delete') {
        setBook((prev) => prev ? { ...prev, uploadJobs: (prev.uploadJobs ?? []).filter((job) => job.id !== jobId) } : prev);
        setPagesByJob((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
        if (activeQueueJobId === jobId) {
          setActiveQueueJobId(null);
        }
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
        if (activeQueueJobId === jobId) {
          await loadJobPages(token, jobId);
        }
      }
      toast.success(
        action === 'halt'
          ? '중단 요청을 전송했습니다.'
          : action === 'restart'
            ? '이어받기 요청을 전송했습니다.'
            : '작업 삭제를 시작했습니다.'
      );
    } catch (err) {
      showError(err instanceof Error ? err.message : `작업 ${action} 실패`);
      setOptimisticJobStatus((prev) => {
        const next = { ...prev };
        if (previousStatus) next[jobId] = previousStatus;
        else delete next[jobId];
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
    const nextOpened = activeQueueJobId !== jobId;
    setActiveQueueJobId(nextOpened ? jobId : null);
    if (nextOpened) void loadJobPages(token, jobId);
  }

  function toggleQueueImage(pageId: string) {
    setVisibleQueueImages((prev) => ({ ...prev, [pageId]: !prev[pageId] }));
  }

  function toggleQueueOutput(pageId: string) {
    setVisibleQueueOutputs((prev) => ({ ...prev, [pageId]: !prev[pageId] }));
  }

  function setAllQueueImages(open: boolean) {
    const pages = activeQueueJob ? (pagesByJob[activeQueueJob.id] ?? []) : [];
    const next: Record<string, boolean> = {};
    for (const page of pages) {
      next[page.id] = open;
    }
    setVisibleQueueImages(next);
  }

  function setAllQueueOutputs(open: boolean) {
    const pages = activeQueueJob ? (pagesByJob[activeQueueJob.id] ?? []) : [];
    const next: Record<string, boolean> = {};
    for (const page of pages) {
      next[page.id] = open;
    }
    setVisibleQueueOutputs(next);
  }

  function toggleMajorGroup(majorTitle: string) {
    setExpandedMajors((prev) => ({
      ...prev,
      [majorTitle]: !prev[majorTitle]
    }));
  }

  if (!book) {
    return (
      <AppShell>
        {error ? (
          <Card className="border-destructive/30 bg-destructive/10">
            <CardContent className="p-5 text-sm text-destructive">{error}</CardContent>
          </Card>
        ) : null}
      </AppShell>
    );
  }

  return (
    <AppShell>
      <Card className="border-white/10 bg-white/6 shadow-2xl shadow-black/20 backdrop-blur-xl">
        <CardHeader>
          <SectionHeading
            eyebrow="Book Workspace"
            title={book.title}
            description={latestJob ? `최근 작업 상태: ${optimisticJobStatus[latestJob.id] ?? latestJob.status}` : '아직 시작된 업로드 작업이 없습니다.'}
            actions={
              <>
                <NavButton href="/books" variant="secondary">목록으로</NavButton>
                <Button
                  variant="destructive"
                  onClick={() =>
                    requestConfirmation({
                      title: '책 삭제',
                      description: `'${book.title}' 책을 삭제할까요? 이 작업은 되돌릴 수 없습니다.`,
                      confirmLabel: '삭제',
                      confirmVariant: 'destructive',
                      action: removeBook
                    })
                  }
                  disabled={deleting}
                >
                  <Trash2 className="mr-2 size-4" />
                  {deleting ? '삭제 중...' : '책 삭제'}
                </Button>
              </>
            }
          />
        </CardHeader>
        <CardContent className="space-y-4">
          {latestJob ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={optimisticJobStatus[latestJob.id] ?? latestJob.status} />
                <Badge variant="secondary">{latestJob.processedPages}/{latestJob.totalPages}</Badge>
                <Badge variant="secondary">실패 {latestJob.failedPages}</Badge>
              </div>
              <ProgressRow label="OCR 작업 진행" value={latestJobPercent} meta={`${latestJob.processedPages}/${latestJob.totalPages} 페이지 처리`} />
            </>
          ) : null}
        </CardContent>
      </Card>

      {error ? (
        <Card className="border-destructive/30 bg-destructive/10">
          <CardContent className="p-5 text-sm text-destructive">{error}</CardContent>
        </Card>
      ) : null}

      {activeUpload ? (
        <Card className="border-white/10 bg-white/6">
          <CardHeader>
            <CardTitle>업로드 진행 중</CardTitle>
            <CardDescription>파일 업로드 자체의 네트워크 진행률입니다.</CardDescription>
          </CardHeader>
          <CardContent>
            <ProgressRow
              label={activeUpload.label}
              value={activeUpload.percent}
              meta={`${activeUpload.fileCount}개 파일 / ${(activeUpload.loaded / 1024 / 1024).toFixed(1)}MB / ${(activeUpload.total / 1024 / 1024).toFixed(1)}MB`}
            />
          </CardContent>
        </Card>
      ) : null}

      <section className="grid gap-4 xl:grid-cols-2">
        <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><FileArchive className="size-5" /> ZIP 업로드</CardTitle>
            <CardDescription>압축 파일 내부 이미지를 자연 정렬로 수집해 OCR 큐에 넣습니다.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={uploadZip} className="space-y-4">
              <Input type="file" accept=".zip" onChange={(e) => setZipFile(e.target.files?.[0] ?? null)} />
              {zipFile ? <Badge variant="secondary">{zipFile.name}</Badge> : null}
              <Button type="submit" disabled={zipUpload.active || !zipFile}>
                {zipUpload.active ? '업로드 중...' : '업로드'}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><ImagePlus className="size-5" /> 다중 이미지 업로드</CardTitle>
            <CardDescription>선택한 순서대로 업로드하고 서버에서 파일명을 기준으로 다시 정렬합니다.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={uploadImages} className="space-y-4">
              <Input type="file" accept="image/*" multiple onChange={(e) => setImageFiles(Array.from(e.target.files ?? []))} />
              {imageFiles.length > 0 ? <Badge variant="secondary">{imageFiles.length}개 파일 선택됨</Badge> : null}
              <Button type="submit" disabled={imageUpload.active || imageFiles.length === 0}>
                {imageUpload.active ? '업로드 중...' : '업로드'}
              </Button>
            </form>
          </CardContent>
        </Card>
      </section>

      <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Search className="size-5" /> 검색</CardTitle>
          <CardDescription>키워드 검색과 의미검색을 같은 결과 영역에서 전환합니다.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Tabs value={searchMode} onValueChange={(value) => setSearchMode(value as 'keyword' | 'semantic')}>
            <TabsList className="bg-white/6">
              <TabsTrigger value="keyword">키워드</TabsTrigger>
              <TabsTrigger value="semantic">의미검색</TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="검색어" />
            <Button type="button" onClick={search}>검색</Button>
          </div>
          <div className="grid gap-3">
            {results.map((result) => (
              <Card key={result.id} className="border-white/8 bg-white/4 shadow-none">
                <CardContent className="space-y-2 p-5">
                  <div className="flex items-center justify-between gap-3">
                    <p className="font-medium text-foreground">{result.chapterTitle}</p>
                    <Badge variant="secondary">score {result.score.toFixed(4)}</Badge>
                  </div>
                  <p className="text-sm leading-7 text-muted-foreground">{result.content.slice(0, 240)}</p>
                </CardContent>
              </Card>
            ))}
            {results.length === 0 ? <p className="text-sm text-muted-foreground">검색 결과가 여기에 표시됩니다.</p> : null}
          </div>
        </CardContent>
      </Card>

      <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
        <CardHeader className="space-y-5">
          <SectionHeading
            eyebrow="Reading Flow"
            title="챕터 목차"
            description="챕터 재구성과 수식 복구는 자동이 아니라 수동 실행입니다. 이전 OCR에 사용한 같은 모델을 그대로 사용합니다."
            actions={
              <>
                <Button variant="secondary" onClick={runMarkdownRepair} disabled={repairLoading || anyLlmTaskRunning}>
                  <WandSparkles className="mr-2 size-4" />
                  {repairLoading || repairTask?.state === 'RUNNING' ? 'LLM 수식 복구 중...' : 'LLM 수식/Markdown 복구 실행'}
                </Button>
                {repairTask?.state === 'RUNNING' ? (
                  <Button variant="secondary" onClick={stopMarkdownRepair} disabled={repairStopping}>
                    <Pause className="mr-2 size-4" />
                    {repairStopping ? '복구 중단 중...' : '복구 중단'}
                  </Button>
                ) : null}
                {(repairTask && repairTask.state !== 'IDLE') ? (
                  <Button variant="secondary" onClick={() => setRepairSheetOpen(true)}>
                    <PanelBottomOpen className="mr-2 size-4" />
                    복구 진행 보기
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  onClick={() =>
                    requestConfirmation({
                      title: '복구 롤백',
                      description: '가장 최근의 LLM 수식/Markdown 복구 이전 상태로 되돌릴까요?',
                      confirmLabel: '되돌리기',
                      confirmVariant: 'outline',
                      action: restoreMarkdownRepair
                    })
                  }
                  disabled={restoreLoading || anyLlmTaskRunning || !book.repairRollbackAvailable}
                >
                  <RotateCcw className="mr-2 size-4" />
                  {restoreLoading || restoreTask?.state === 'RUNNING' ? '복원 중...' : 'LaTeX 복구 이전으로 되돌리기'}
                </Button>
                <Button variant="secondary" onClick={runStructureRebuild} disabled={restructureLoading || anyLlmTaskRunning}>
                  <RefreshCcw className="mr-2 size-4" />
                  {restructureLoading || restructureTask?.state === 'RUNNING' ? 'LLM 구조 정리 중...' : 'LLM 구조 정리 실행'}
                </Button>
                {firstChapter ? (
                  <NavButton href={`/books/${book.id}/chapters/${firstChapter.chapterOrder}`}>
                    <BookOpen className="mr-2 size-4" />
                    첫 챕터 열기
                  </NavButton>
                ) : null}
              </>
            }
          />
          <div className="space-y-3">
            {repairTask && repairTask.state !== 'IDLE' ? (
              <ProgressRow label={`수식/Markdown 복구: ${repairTask.label}`} value={taskPercent(repairTask)} meta={`${repairTask.processed}/${Math.max(repairTask.total, 1)} ${repairTask.message ?? ''}`.trim()} />
            ) : null}
            {restoreTask && restoreTask.state !== 'IDLE' ? (
              <ProgressRow label={`복원: ${restoreTask.label}`} value={taskPercent(restoreTask)} meta={`${restoreTask.processed}/${Math.max(restoreTask.total, 1)} ${restoreTask.message ?? ''}`.trim()} />
            ) : null}
            {restructureTask && restructureTask.state !== 'IDLE' ? (
              <ProgressRow label={`구조 정리: ${restructureTask.label}`} value={taskPercent(restructureTask)} meta={`${restructureTask.processed}/${Math.max(restructureTask.total, 1)} ${restructureTask.message ?? ''}`.trim()} />
            ) : null}
          </div>
          {repairMessage ? <p className="text-sm text-muted-foreground">{repairMessage}</p> : null}
          {restoreMessage ? <p className="text-sm text-muted-foreground">{restoreMessage}</p> : null}
          {restructureMessage ? <p className="text-sm text-muted-foreground">{restructureMessage}</p> : null}
        </CardHeader>
        <CardContent>
          {chapters.length === 0 ? (
            <p className="text-sm text-muted-foreground">아직 생성된 챕터가 없습니다.</p>
          ) : (
            <div className="grid gap-6 lg:grid-cols-2">
              <div className="space-y-3">
                <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Front Matter</p>
                <div className="space-y-2">
                  {frontMatterChapters.length > 0 ? frontMatterChapters.map((chapter) => <ChapterLink key={chapter.id} bookId={book.id} chapter={chapter} />) : <p className="text-sm text-muted-foreground">항목 없음</p>}
                </div>
              </div>
              <div className="space-y-3">
                <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Body</p>
                <div className="space-y-3">
                  {bodyChapterGroups.length > 0 ? bodyChapterGroups.map((group, index) => {
                    const expanded = expandedMajors[group.majorTitle] ?? index === 0;
                    return (
                      <div key={group.majorTitle} className="rounded-3xl border border-white/8 bg-white/4 p-3">
                        <button
                          type="button"
                          onClick={() => toggleMajorGroup(group.majorTitle)}
                          aria-expanded={expanded}
                          className="flex w-full items-center justify-between gap-3 text-left"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-foreground">{group.majorTitle}</p>
                            <p className="text-xs text-muted-foreground">{group.chapters.length}개 소단원</p>
                          </div>
                          {expanded ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
                        </button>
                        {expanded ? (
                          <div className="mt-3 space-y-2">
                            {group.chapters.map((chapter) => (
                              <ChapterLink key={chapter.id} bookId={book.id} chapter={{ ...chapter, title: chapter.subTitle }} />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  }) : <p className="text-sm text-muted-foreground">항목 없음</p>}
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
        <CardHeader>
          <CardTitle>업로드 작업 목록</CardTitle>
          <CardDescription>각 작업의 진행 상태와 실시간 OCR 큐를 책 단위에서 확인합니다.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {(book.uploadJobs ?? []).length === 0 ? <p className="text-sm text-muted-foreground">등록된 작업이 없습니다.</p> : null}
          {(book.uploadJobs ?? []).map((job) => {
            const effectiveStatus = optimisticJobStatus[job.id] ?? job.status;
            const isBusy = jobActionLoading !== null;
            const percent = job.totalPages > 0 ? Math.round((job.processedPages / job.totalPages) * 100) : 0;

            return (
              <Card key={job.id} className="border-white/8 bg-white/4 shadow-none">
                <CardHeader className="space-y-4">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    <div className="space-y-2">
                      <CardTitle className="break-all text-lg tracking-tight">{job.id}</CardTitle>
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge status={effectiveStatus} />
                        <Badge variant="secondary">{job.processedPages}/{job.totalPages}</Badge>
                        <Badge variant="secondary">실패 {job.failedPages}</Badge>
                        {job.latestRecovery ? <Badge variant="secondary">자동 복구됨</Badge> : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isBusy || !['PENDING', 'PROCESSING'].includes(effectiveStatus)}
                        onClick={() =>
                          requestConfirmation({
                            title: '작업 중단',
                            description: '이 작업을 같은 job 상태로 멈춥니다. 나중에 이어받을 수 있습니다.',
                            confirmLabel: '중단',
                            confirmVariant: 'outline',
                            action: () => runJobAction(job.id, 'halt')
                          })
                        }
                      >
                        <Pause className="mr-2 size-4" />중단
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isBusy || ['PENDING', 'PROCESSING', 'HALT_REQUESTED'].includes(effectiveStatus) || effectiveStatus === 'COMPLETED'}
                        onClick={() =>
                          requestConfirmation({
                            title: '작업 이어받기',
                            description: '실패한 이미지와 아직 완료되지 않은 이미지만 같은 job에서 이어서 진행합니다.',
                            confirmLabel: '이어받기',
                            action: () => runJobAction(job.id, 'restart')
                          })
                        }
                      >
                        <Play className="mr-2 size-4" />이어받기
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isBusy || ['DELETING'].includes(effectiveStatus)}
                        onClick={() =>
                          requestConfirmation({
                            title: '작업 삭제',
                            description: '이 작업을 삭제할까요? 진행 중인 OCR 요청도 중단하고 연결된 이미지/Markdown 산출물도 함께 삭제합니다.',
                            confirmLabel: '작업 삭제',
                            confirmVariant: 'destructive',
                            action: () => runJobAction(job.id, 'delete')
                          })
                        }
                      >
                        <Trash2 className="mr-2 size-4" />삭제
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => toggleQueue(job.id)} disabled={isBusy}>
                        <PanelBottomOpen className="mr-2 size-4" />
                        {activeQueueJobId === job.id ? '실시간 OCR 큐 닫기' : '실시간 OCR 큐 열기'}
                      </Button>
                    </div>
                  </div>
                  <ProgressRow label="작업 진행률" value={percent} meta={jobFeedback[job.id]} />
                  {job.latestRecovery ? (
                    <p className="text-xs text-amber-200">
                      자동 복구: {new Date(job.latestRecovery.at).toLocaleString()} · {job.latestRecovery.fromStatus ?? 'PROCESSING'} 상태가 {job.latestRecovery.errorCode ?? 'WORKER_RECOVERY_STALE'}로 정리됨
                    </p>
                  ) : null}
                  {job.failureReasons && job.failureReasons.length > 0 ? (
                    <div className="space-y-1 rounded-2xl bg-black/20 px-3 py-3 text-xs text-amber-100">
                      <p className="font-medium text-amber-200">실패 이유</p>
                      {job.failureReasons.map((failure, index) => (
                        <p key={`${job.id}-failure-${index}`} className="break-all">
                          {failure.pageOrder ? `p.${failure.pageOrder}` : 'job'}{failure.sourcePath ? ` · ${failure.sourcePath}` : ''} · {failure.reason}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    생성: {new Date(job.createdAt).toLocaleString()}
                    {job.startedAt ? ` / 시작: ${new Date(job.startedAt).toLocaleString()}` : ''}
                    {job.finishedAt ? ` / 종료: ${new Date(job.finishedAt).toLocaleString()}` : ''}
                  </p>
                </CardHeader>
              </Card>
            );
          })}
        </CardContent>
      </Card>
      <Sheet open={!!activeQueueJobId} onOpenChange={(open) => { if (!open) setActiveQueueJobId(null); }}>
        <SheetContent side="right" className="flex h-full w-full flex-col border-white/10 bg-card/96 p-0 sm:max-w-4xl">
          {activeQueueJob ? (
            <>
              <SheetHeader className="shrink-0 space-y-4 border-b border-white/8 px-6 py-5">
                <SheetTitle>실시간 OCR 큐</SheetTitle>
                <SheetDescription className="break-all">
                  job {activeQueueJob.id} · {optimisticJobStatus[activeQueueJob.id] ?? activeQueueJob.status}
                </SheetDescription>
                <ProgressRow
                  label="작업 진행률"
                  value={activeQueueJob.totalPages > 0 ? Math.round((activeQueueJob.processedPages / activeQueueJob.totalPages) * 100) : 0}
                  meta={`${activeQueueJob.processedPages}/${activeQueueJob.totalPages} 페이지 · 실패 ${activeQueueJob.failedPages}`}
                />
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="secondary" size="sm" onClick={() => setAllQueueImages(true)}>
                    이미지 전체 펼치기
                  </Button>
                  <Button type="button" variant="secondary" size="sm" onClick={() => setAllQueueImages(false)}>
                    이미지 전체 접기
                  </Button>
                  <Button type="button" variant="secondary" size="sm" onClick={() => setAllQueueOutputs(true)}>
                    출력 전체 펼치기
                  </Button>
                  <Button type="button" variant="secondary" size="sm" onClick={() => setAllQueueOutputs(false)}>
                    출력 전체 접기
                  </Button>
                </div>
              </SheetHeader>
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                <div className="space-y-4 pb-6">
                  {(pagesByJob[activeQueueJob.id] ?? []).map((page) => (
                    <Card key={page.id} className="border-white/8 bg-card/80 shadow-none">
                      <CardHeader className="space-y-2 py-4">
                        <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                          <div className="min-w-0 flex flex-wrap items-center gap-2">
                            <Badge variant="secondary">#{page.pageOrder}</Badge>
                            <StatusBadge status={page.status} />
                            <p className="truncate text-xs text-muted-foreground">{page.sourcePath}</p>
                          </div>
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            {page.imageKey ? (
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={() => toggleQueueImage(page.id)}
                              >
                                {visibleQueueImages[page.id] ? <EyeOff className="mr-2 size-4" /> : <Eye className="mr-2 size-4" />}
                                {visibleQueueImages[page.id] ? '이미지 숨기기' : '이미지 보기'}
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => toggleQueueOutput(page.id)}
                            >
                              {visibleQueueOutputs[page.id] ? '출력 숨기기' : '출력 보기'}
                            </Button>
                          </div>
                        </div>
                        {page.status === 'FAILED' && page.text?.trim() ? (
                          <p className="break-all text-xs text-amber-200">{page.text.trim()}</p>
                        ) : null}
                      </CardHeader>
                      {visibleQueueImages[page.id] || visibleQueueOutputs[page.id] ? (
                        <CardContent className={`grid gap-4 ${(visibleQueueImages[page.id] && visibleQueueOutputs[page.id]) ? 'lg:grid-cols-[280px_minmax(0,1fr)]' : ''}`}>
                          {visibleQueueImages[page.id] ? (
                            <div className="space-y-3">
                              {page.imageKey ? (
                                <QueueImage path={`/books/${book.id}/jobs/${activeQueueJob.id}/pages/${page.pageOrder}/image`} alt={`page-${page.pageOrder}`} />
                              ) : (
                                <p className="text-sm text-muted-foreground">이미지 준비 중...</p>
                              )}
                            </div>
                          ) : null}
                          {visibleQueueOutputs[page.id] ? (
                            <div className="ocr-preview min-w-0">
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
                          ) : null}
                        </CardContent>
                      ) : null}
                    </Card>
                  ))}
                  {(pagesByJob[activeQueueJob.id] ?? []).length === 0 ? <p className="text-sm text-muted-foreground">아직 페이지가 준비되지 않았습니다.</p> : null}
                </div>
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
      <Sheet open={repairSheetOpen} onOpenChange={setRepairSheetOpen}>
        <SheetContent side="right" className="flex h-full w-full flex-col border-white/10 bg-card/96 p-0 sm:max-w-3xl">
          <div className="flex min-h-0 flex-1 flex-col">
            <SheetHeader className="shrink-0 space-y-4 border-b border-white/8 px-6 py-5">
              <SheetTitle>LLM 수식/Markdown 복구</SheetTitle>
              <SheetDescription>
                페이지별 복구 상태와 렌더 검증 결과를 표시합니다.
              </SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
              <div className="space-y-3 pb-8">
                {repairPages.length === 0 ? <p className="text-sm text-muted-foreground">복구 작업 정보가 없습니다.</p> : null}
                {repairPages.map((page) => (
                  <Card key={page.pageId} className="border-white/8 bg-white/4 shadow-none">
                    <CardHeader className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="secondary">p.{page.pageOrder}</Badge>
                        <Badge variant="secondary">{page.status}</Badge>
                        <Badge variant="secondary">{page.attempt}/{page.maxAttempts}</Badge>
                        <span className="text-sm text-muted-foreground">{page.sourcePath}</span>
                      </div>
                    </CardHeader>
                    {page.message || page.streamText ? (
                      <CardContent className="pt-0">
                        {page.message ? <p className="text-sm text-muted-foreground">{page.message}</p> : null}
                        {page.streamText ? (
                          <pre className="mt-3 max-h-72 overflow-auto rounded-xl bg-black/30 p-3 text-xs leading-6 text-foreground whitespace-pre-wrap break-words">
                            {page.streamText}
                          </pre>
                        ) : null}
                      </CardContent>
                    ) : null}
                  </Card>
                ))}
              </div>
            </div>
          </div>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={!!confirmState}
        onOpenChange={(open) => {
          if (!open && !confirmPending) setConfirmState(null);
        }}
        title={confirmState?.title ?? ''}
        description={confirmState?.description ?? ''}
        confirmLabel={confirmState?.confirmLabel ?? '확인'}
        confirmVariant={confirmState?.confirmVariant}
        pending={confirmPending}
        onConfirm={handleConfirm}
      />
    </AppShell>
  );
}
