'use client';

import { FormEvent, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { toast } from '@book2md/ui';
import { apiFetch, apiUpload } from '@/lib/api';
import { getAccessToken } from '@/lib/auth';
import type {
  BodyChapterGroup,
  Book,
  ConceptCloud,
  ConfirmState,
  JobAction,
  JobPage,
  LlmTask,
  RepairPage,
  SearchResult,
  UploadProgressState
} from './book-detail.types';
import { getFirstReadableChapter, splitChapterTitle } from './book-detail.utils';

export function useBookDetailController() {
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
  const [repairStopping, setRepairStopping] = useState(false);
  const [repairMessage, setRepairMessage] = useState<string | null>(null);
  const [embeddingLoading, setEmbeddingLoading] = useState(false);
  const [embeddingMessage, setEmbeddingMessage] = useState<string | null>(null);
  const [conceptCloud, setConceptCloud] = useState<ConceptCloud | null>(null);
  const [conceptCloudLoading, setConceptCloudLoading] = useState(false);
  const [conceptCloudMessage, setConceptCloudMessage] = useState<string | null>(null);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [restoreMessage, setRestoreMessage] = useState<string | null>(null);
  const [dismissedTaskProgress, setDismissedTaskProgress] = useState<Record<'repair' | 'restore' | 'restructure', string | null>>({
    repair: null,
    restore: null,
    restructure: null
  });
  const [imageUpload, setImageUpload] = useState<UploadProgressState>({
    active: false,
    label: '이미지 업로드',
    percent: 0,
    loaded: 0,
    total: 0,
    fileCount: 0
  });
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
  const firstChapter = getFirstReadableChapter(chapters);
  const activeQueueJob = (book?.uploadJobs ?? []).find((job) => job.id === activeQueueJobId) ?? null;
  const repairTask = book?.llmTasks?.repair ?? null;
  const restructureTask = book?.llmTasks?.restructure ?? null;
  const restoreTask = book?.llmTasks?.restore ?? null;
  const embeddingTask = book?.embeddingTask ?? null;
  const conceptCloudTask = book?.conceptCloudTask ?? null;
  const anyLlmTaskRunning =
    repairTask?.state === 'RUNNING' ||
    restructureTask?.state === 'RUNNING' ||
    restoreTask?.state === 'RUNNING';
  const activeUpload = zipUpload.active ? zipUpload : imageUpload.active ? imageUpload : null;
  const repairTaskKey = createTaskProgressKey(repairTask);
  const restoreTaskKey = createTaskProgressKey(restoreTask);
  const restructureTaskKey = createTaskProgressKey(restructureTask);
  const showRepairTaskProgress = shouldShowTaskProgress(repairTask, dismissedTaskProgress.repair, repairTaskKey);
  const showRestoreTaskProgress = shouldShowTaskProgress(restoreTask, dismissedTaskProgress.restore, restoreTaskKey);
  const showRebuildTaskProgress = shouldShowTaskProgress(restructureTask, dismissedTaskProgress.restructure, restructureTaskKey);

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
    if (!token || !activeQueueJobId) {
      return;
    }

    void loadJobPages(token, activeQueueJobId);
    const timer = setInterval(() => {
      void loadJobPages(token, activeQueueJobId);
    }, 800);
    return () => clearInterval(timer);
  }, [activeQueueJobId, id]);

  useEffect(() => {
    const token = getAccessToken();
    if (!token || !repairSheetOpen) {
      return;
    }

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
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [id, repairSheetOpen, repairTask?.state]);

  useEffect(() => {
    const token = getAccessToken();
    if (!token) {
      return;
    }

    if (!book?.conceptCloudAvailable) {
      setConceptCloud(null);
      return;
    }

    void loadConceptCloud(token);
  }, [id, book?.conceptCloudAvailable]);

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
    if (!book?.uploadJobs?.length) {
      return;
    }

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

  useEffect(() => {
    setDismissedTaskProgress((prev) => resetDismissedTaskProgress(prev, repairTask, 'repair'));
  }, [repairTaskKey, repairTask?.state]);

  useEffect(() => {
    setDismissedTaskProgress((prev) => resetDismissedTaskProgress(prev, restoreTask, 'restore'));
  }, [restoreTaskKey, restoreTask?.state]);

  useEffect(() => {
    setDismissedTaskProgress((prev) => resetDismissedTaskProgress(prev, restructureTask, 'restructure'));
  }, [restructureTaskKey, restructureTask?.state]);

  function showError(message: string) {
    setError(message);
    toast.error(message);
  }

  function requestConfirmation(state: ConfirmState) {
    setConfirmState(state);
  }

  function clearConfirmation() {
    setConfirmState(null);
  }

  async function handleConfirm() {
    if (!confirmState || confirmPending) {
      return;
    }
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
          if (next[job.id] === 'HALT_REQUESTED' && job.status === 'PAUSED') {
            delete next[job.id];
          }
          if (
            next[job.id] === 'RESTARTING' &&
            ['PENDING', 'PROCESSING', 'PAUSED', 'PARTIAL_SUCCESS', 'FAILED', 'CANCELED'].includes(job.status)
          ) {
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

  async function loadRepairPages(token: string) {
    try {
      const pages = await apiFetch<RepairPage[]>(`/books/${id}/repair-pages`, token);
      setRepairPages(pages);
    } catch (err) {
      setError(err instanceof Error ? err.message : '복구 페이지 조회 실패');
    }
  }

  async function loadConceptCloud(token: string) {
    try {
      const data = await apiFetch<ConceptCloud>(`/books/${id}/concept-cloud`, token);
      setConceptCloud(data.available ? data : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '개념 워드 클라우드 조회 실패');
    }
  }

  async function uploadZip(event: FormEvent) {
    event.preventDefault();
    const token = getAccessToken();
    if (!token || !zipFile) {
      return;
    }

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
      await apiUpload<{ jobId: string }>(
        `/books/${id}/uploads/zip`,
        token,
        formData,
        ({ loaded, total, percent }) => {
          setZipUpload({
            active: true,
            label: 'ZIP 업로드',
            percent,
            loaded,
            total,
            fileCount: 1
          });
        }
      );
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
    if (!token || imageFiles.length === 0) {
      return;
    }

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
      await apiUpload<{ jobId: string }>(
        `/books/${id}/uploads/images`,
        token,
        formData,
        ({ loaded, total, percent }) => {
          setImageUpload({
            active: true,
            label: '이미지 업로드',
            percent,
            loaded,
            total,
            fileCount: imageFiles.length
          });
        }
      );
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
    if (!token || !query.trim()) {
      return;
    }

    try {
      const data = await apiFetch<SearchResult[]>(
        `/books/${id}/search?query=${encodeURIComponent(query)}&mode=${searchMode}`,
        token
      );
      setResults(data);
      toast.success(`${data.length}개 결과`);
    } catch (err) {
      showError(err instanceof Error ? err.message : '검색 실패');
    }
  }

  async function runStructureRebuild() {
    const token = getAccessToken();
    if (!token) {
      return;
    }

    setRestructureLoading(true);
    setRestructureMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; modelId: string; task?: LlmTask }>(
        `/books/${id}/restructure`,
        token,
        { method: 'POST' }
      );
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

  async function runPageEmbedding() {
    const token = getAccessToken();
    if (!token) {
      return;
    }

    setEmbeddingLoading(true);
    setEmbeddingMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; modelId?: string; task?: LlmTask }>(
        `/books/${id}/embeddings`,
        token,
        { method: 'POST' }
      );
      await loadBook(token);
      const message = result.task?.message ?? `페이지 임베딩 생성을 시작했습니다.${result.modelId ? ` 모델 ${result.modelId}` : ''}`;
      setEmbeddingMessage(message);
      toast.success(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : '페이지 임베딩 생성 실패';
      setEmbeddingMessage(message);
      toast.error(message);
    } finally {
      setEmbeddingLoading(false);
    }
  }

  async function runConceptCloud() {
    const token = getAccessToken();
    if (!token) {
      return;
    }

    setConceptCloudLoading(true);
    setConceptCloudMessage(null);
    setConceptCloud(null);
    try {
      const result = await apiFetch<{ accepted: boolean; modelId?: string; task?: LlmTask }>(
        `/books/${id}/concept-cloud`,
        token,
        { method: 'POST' }
      );
      await loadBook(token);
      const message = result.task?.message ?? `개념 워드 클라우드 생성을 시작했습니다.${result.modelId ? ` 모델 ${result.modelId}` : ''}`;
      setConceptCloudMessage(message);
      toast.success(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : '개념 워드 클라우드 생성 실패';
      setConceptCloudMessage(message);
      toast.error(message);
    } finally {
      setConceptCloudLoading(false);
    }
  }

  async function runMarkdownRepair() {
    const token = getAccessToken();
    if (!token) {
      return;
    }

    setRepairLoading(true);
    setRepairMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; modelId: string; task?: LlmTask }>(
        `/books/${id}/repair-markdown`,
        token,
        { method: 'POST' }
      );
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
    if (!token) {
      return;
    }

    setRepairStopping(true);
    try {
      const result = await apiFetch<{ accepted: boolean; task?: LlmTask }>(
        `/books/${id}/repair-markdown/stop`,
        token,
        { method: 'POST' }
      );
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
    if (!token || !book?.repairRollbackAvailable) {
      return;
    }

    setRestoreLoading(true);
    setRestoreMessage(null);
    try {
      const result = await apiFetch<{ accepted: boolean; task?: LlmTask }>(
        `/books/${id}/restore-markdown-repair`,
        token,
        { method: 'POST' }
      );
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
    if (!token || !book || deleting) {
      return;
    }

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
    if (!token || !book) {
      return;
    }

    const previousStatus = optimisticJobStatus[jobId];
    const nextStatus =
      action === 'halt' ? 'HALT_REQUESTED' : action === 'restart' ? 'RESTARTING' : 'DELETING';

    setJobActionLoading(`${action}:${jobId}`);
    setOptimisticJobStatus((prev) => ({ ...prev, [jobId]: nextStatus }));
    setJobFeedback((prev) => ({
      ...prev,
      [jobId]:
        action === 'halt'
          ? '중단 요청 전송됨'
          : action === 'restart'
            ? '이어받기 요청 전송됨'
            : '삭제 진행 중'
    }));

    try {
      const method = action === 'delete' ? 'DELETE' : 'POST';
      const endpoint = action === 'halt' ? 'pause' : action;
      await apiFetch(
        `/books/${book.id}/jobs/${jobId}/${action === 'delete' ? '' : endpoint}`.replace(/\/$/, ''),
        token,
        { method }
      );

      if (action === 'delete') {
        setBook((prev) =>
          prev
            ? { ...prev, uploadJobs: (prev.uploadJobs ?? []).filter((job) => job.id !== jobId) }
            : prev
        );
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
    if (!token) {
      return;
    }
    const nextOpened = activeQueueJobId !== jobId;
    setActiveQueueJobId(nextOpened ? jobId : null);
    if (nextOpened) {
      void loadJobPages(token, jobId);
    }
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

  function closeQueue() {
    setActiveQueueJobId(null);
  }

  function dismissTaskProgress(taskType: 'repair' | 'restore' | 'restructure') {
    const taskKey =
      taskType === 'repair' ? repairTaskKey : taskType === 'restore' ? restoreTaskKey : restructureTaskKey;

    if (!taskKey) {
      return;
    }

    setDismissedTaskProgress((prev) => ({
      ...prev,
      [taskType]: taskKey
    }));
  }

  return {
    activeQueueJob,
    activeQueueJobId,
    activeUpload,
    anyLlmTaskRunning,
    bodyChapterGroups,
    book,
    chapters,
    clearConfirmation,
    closeQueue,
    confirmPending,
    confirmState,
    conceptCloud,
    conceptCloudLoading,
    conceptCloudMessage,
    conceptCloudTask,
    deleting,
    embeddingLoading,
    embeddingMessage,
    embeddingTask,
    error,
    expandedMajors,
    firstChapter,
    frontMatterChapters,
    handleConfirm,
    imageFiles,
    imageUpload,
    jobActionLoading,
    jobFeedback,
    latestJob,
    optimisticJobStatus,
    pagesByJob,
    query,
    repairLoading,
    repairMessage,
    repairPages,
    repairRollbackAvailable: !!book?.repairRollbackAvailable,
    repairSheetOpen,
    repairStopping,
    repairTask,
    showRepairTaskProgress,
    showRestoreTaskProgress,
    showRebuildTaskProgress,
    requestConfirmation,
    restoreLoading,
    restoreMessage,
    restoreTask,
    results,
    restructureLoading,
    restructureMessage,
    restructureTask,
    search,
    searchMode,
    setImageFiles,
    setQuery,
    setRepairSheetOpen,
    setSearchMode,
    setZipFile,
    toggleMajorGroup,
    toggleQueue,
    toggleQueueImage,
    toggleQueueOutput,
    uploadImages,
    uploadZip,
    visibleQueueImages,
    visibleQueueOutputs,
    zipFile,
    zipUpload,
    removeBook,
    restoreMarkdownRepair,
    runConceptCloud,
    runJobAction,
    runMarkdownRepair,
    runPageEmbedding,
    runStructureRebuild,
    setAllQueueImages,
    setAllQueueOutputs,
    stopMarkdownRepair,
    dismissTaskProgress
  };
}

function createTaskProgressKey(task: LlmTask | null) {
  if (!task || task.state === 'IDLE') {
    return null;
  }

  return JSON.stringify({
    state: task.state,
    processed: task.processed,
    total: task.total,
    label: task.label,
    message: task.message ?? '',
    updatedAt: task.updatedAt ?? ''
  });
}

function shouldShowTaskProgress(task: LlmTask | null, dismissedKey: string | null, taskKey: string | null) {
  if (!task || task.state === 'IDLE' || !taskKey) {
    return false;
  }

  if (task.state === 'RUNNING') {
    return true;
  }

  return dismissedKey !== taskKey;
}

function resetDismissedTaskProgress(
  prev: Record<'repair' | 'restore' | 'restructure', string | null>,
  task: LlmTask | null,
  taskType: 'repair' | 'restore' | 'restructure'
) {
  if (!task || task.state === 'IDLE' || task.state === 'RUNNING') {
    if (prev[taskType] == null) {
      return prev;
    }
    return {
      ...prev,
      [taskType]: null
    };
  }

  return prev;
}
