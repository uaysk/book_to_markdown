import { ChapterType } from '@book2md/database';

import type { Prisma } from '@book2md/database';
import type { UserRole } from '@book2md/shared';

export interface UserContext {
  sub: string;
  role: UserRole;
}

export interface PageOcrOutput {
  pageOrder: number;
  sourcePath: string;
  markdown: string;
}

export interface StructuredPageDocument extends PageOcrOutput {
  majorOrder: number;
  majorTitle: string;
  majorSlug: string;
  subOrder: number;
  subTitle: string;
  subSlug: string;
  markdownKey: string;
}

export interface StructuredChapterDocument {
  chapterOrder: number;
  chapterType: ChapterType;
  title: string;
  slug: string;
  hasContent: boolean;
  markdownKey: string;
  markdown: string;
  pages: StructuredPageDocument[];
}

export interface StructuredBookDocuments {
  chapters: StructuredChapterDocument[];
  fullMarkdown: string;
}

export interface PlannedChapterOutlineEntry {
  chapterType: ChapterType;
  title: string;
  majorTitle: string;
  subTitle: string;
  tocLocator: number | null;
  startPage: number | null;
}

export interface OutlineDraft {
  tocPageOrders: number[];
  frontMatter: Array<{ title: string }>;
  chapters: Array<{ majorTitle: string; subTitle: string; tocLocator: number | null }>;
}

export interface CandidateMatchEntry {
  chapterType: ChapterType;
  title: string;
  majorTitle: string;
  subTitle: string;
  tocLocator: number | null;
  candidates: Array<{
    pageOrder: number;
    signals: string[];
    snippet: string;
  }>;
}

export interface MathRepairSegment {
  id: string;
  original: string;
}

export interface RepairBatchUnit {
  requestId: string;
  pageOrder: number;
  sourcePath: string;
  validationIssues: string[];
  segments: MathRepairSegment[];
}

export interface MarkdownRepairSnapshot {
  backupKey: string;
  pageCount: number;
  createdAt?: string;
}

export interface LlmTaskStatusView {
  state: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELED';
  label: string;
  processed: number;
  total: number;
  message?: string;
  modelId?: string;
  updatedAt?: string;
}

export interface ConceptCloudNodeView {
  id: string;
  label: string;
  aliases: string[];
  summary: string;
  size: number;
  intensity: number;
  color: string;
  x: number;
  y: number;
  z: number;
  occurrences: number;
  chapterCount: number;
  pageCount: number;
  chapters: Array<{
    chapterOrder: number;
    title: string;
  }>;
  relatedPages: Array<{
    pageOrder: number;
    sourcePath: string;
    chapterOrder: number;
    chapterTitle: string;
    snippet: string;
  }>;
}

export interface ConceptCloudLinkView {
  source: string;
  target: string;
  weight: number;
  sharedChunks: number;
}

export interface ConceptCloudView {
  available: boolean;
  sourceJobId: string | null;
  modelId?: string;
  embeddingModelId?: string;
  updatedAt?: string;
  generatedAt?: string;
  graph: {
    nodes: ConceptCloudNodeView[];
    links: ConceptCloudLinkView[];
    summary: {
      totalNodes: number;
      totalLinks: number;
      totalChunks: number;
    };
  };
}

export interface ChapterPageView {
  id: string;
  pageOrder: number;
  sourcePath: string;
  imageKey: string | null;
  markdownKey: string | null;
  markdown: string;
}

export interface RepairPageStatusView {
  pageId: string;
  pageOrder: number;
  sourcePath: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED';
  attempt: number;
  maxAttempts: number;
  message?: string;
  streamText?: string;
  updatedAt?: string;
}

export interface ChapterSummaryView {
  id: string;
  chapterOrder: number;
  chapterType: ChapterType;
  title: string;
  hasContent: boolean;
  markdown: string;
  markdownKey: string;
}

export interface BookChapterDetailView {
  id: string;
  title: string;
  chapters: ChapterSummaryView[];
  currentChapter: ChapterSummaryView;
  pages: ChapterPageView[];
}

export interface UploadJobFailureSummary {
  pageOrder: number | null;
  sourcePath: string | null;
  reason: string;
}

export type JobEventRow = {
  createdAt: Date;
  payload: Prisma.JsonValue | null;
  type: string;
};
