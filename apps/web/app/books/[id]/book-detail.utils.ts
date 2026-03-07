import type { Chapter, LlmTask } from './book-detail.types';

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
