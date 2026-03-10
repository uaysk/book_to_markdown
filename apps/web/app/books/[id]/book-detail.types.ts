export type Chapter = {
  id: string;
  chapterOrder: number;
  chapterType?: 'FRONT_MATTER' | 'BODY';
  title: string;
  markdown: string;
  markdownKey: string;
  hasContent?: boolean;
};

export type Job = {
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

export type JobPage = {
  id: string;
  pageOrder: number;
  sourcePath: string;
  imageKey?: string | null;
  text?: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
};

export type RepairPage = {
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

export type LlmTask = {
  state: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELED';
  label: string;
  processed: number;
  total: number;
  message?: string;
  modelId?: string;
  updatedAt?: string;
};

export type ConceptCloudNode = {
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
};

export type ConceptCloudLink = {
  source: string;
  target: string;
  weight: number;
  sharedChunks: number;
};

export type ConceptCloud = {
  available: boolean;
  sourceJobId: string | null;
  modelId?: string;
  embeddingModelId?: string;
  updatedAt?: string;
  generatedAt?: string;
  graph: {
    nodes: ConceptCloudNode[];
    links: ConceptCloudLink[];
    summary: {
      totalNodes: number;
      totalLinks: number;
      totalChunks: number;
    };
  };
};

export type Book = {
  id: string;
  title: string;
  chapters?: Chapter[];
  uploadJobs?: Job[];
  fullDocument?: { markdown: string } | null;
  embeddingTask?: LlmTask;
  conceptCloudTask?: LlmTask;
  conceptCloudAvailable?: boolean;
  llmTasks?: {
    repair: LlmTask;
    restructure: LlmTask;
    restore: LlmTask;
  };
  repairRollbackAvailable?: boolean;
};

export type BodyChapterGroup = {
  majorTitle: string;
  chapters: Array<Chapter & { subTitle: string }>;
};

export type SearchResult = {
  id: string;
  chapterTitle: string;
  content: string;
  score: number;
};

export type UploadProgressState = {
  active: boolean;
  label: string;
  percent: number;
  loaded: number;
  total: number;
  fileCount: number;
};

export type JobAction = 'halt' | 'restart' | 'delete';

export type ConfirmState = {
  title: string;
  description: string;
  confirmLabel: string;
  confirmVariant?: 'default' | 'secondary' | 'destructive' | 'outline';
  action: () => Promise<void>;
};
