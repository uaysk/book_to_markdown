import type { Chapter, Job, LlmTask } from './book-detail.types';

export function splitChapterTitle(title: string) {
  const [majorTitle, ...rest] = title.split(' / ');
  return {
    majorTitle: (majorTitle ?? title).trim(),
    subTitle: (rest.join(' / ') || majorTitle || title).trim()
  };
}

export function taskPercent(task: LlmTask | null) {
  if (!task || task.total <= 0) {
    return task?.state === 'COMPLETED' ? 100 : 0;
  }

  return Math.max(0, Math.min(100, Math.round((task.processed / task.total) * 100)));
}

export function getFirstReadableChapter(chapters: Chapter[]) {
  const bodyChapter = chapters.find((chapter) => chapter.chapterType !== 'FRONT_MATTER');
  if (bodyChapter) {
    return bodyChapter;
  }

  return chapters.find((chapter) => chapter.chapterType === 'FRONT_MATTER') ?? null;
}

export function estimateJobRemainingLabel(job: Job | null) {
  if (!job) {
    return null;
  }

  if (job.status === 'COMPLETED') {
    return '남은 예상 0초';
  }

  if (job.status !== 'PROCESSING' && job.status !== 'PENDING') {
    return null;
  }

  if (!job.startedAt || job.totalPages <= 0 || job.processedPages <= 0 || job.processedPages >= job.totalPages) {
    return null;
  }

  const startedAt = new Date(job.startedAt).getTime();
  if (!Number.isFinite(startedAt)) {
    return null;
  }

  const elapsedMs = Date.now() - startedAt;
  if (elapsedMs <= 0) {
    return null;
  }

  const msPerPage = elapsedMs / job.processedPages;
  if (!Number.isFinite(msPerPage) || msPerPage <= 0) {
    return null;
  }

  const remainingPages = Math.max(job.totalPages - job.processedPages, 0);
  if (remainingPages <= 0) {
    return '남은 예상 0초';
  }

  const remainingMs = msPerPage * remainingPages;
  return `남은 예상 ${formatRemainingDuration(remainingMs)}`;
}

function formatRemainingDuration(ms: number) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}시간 ${minutes}분`;
  }

  if (minutes > 0) {
    return seconds > 0 ? `${minutes}분 ${seconds}초` : `${minutes}분`;
  }

  return `${seconds}초`;
}
