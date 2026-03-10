'use client';

import type { FormEventHandler } from 'react';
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
  RotateCcw,
  Search,
  Trash2,
  WandSparkles,
  PanelBottomOpen,
  X
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Tabs,
  TabsList,
  TabsTrigger
} from '@book2md/ui';
import { SectionHeading } from '@/app/components/app-shell';
import { MarkdownRenderer } from '@/app/components/markdown-renderer';
import { NavButton } from '@/app/components/nav-button';
import { ProgressRow } from '@/app/components/progress-row';
import { StatusBadge } from '@/app/components/status-badge';
import type {
  BodyChapterGroup,
  Chapter,
  ConceptCloud,
  Job,
  JobAction,
  JobPage,
  LlmTask,
  RepairPage,
  SearchResult,
  UploadProgressState
} from './book-detail.types';
import { estimateJobRemainingLabel, taskPercent } from './book-detail.utils';
import { ChapterLink } from './chapter-link';
import { ConceptCloud3D } from './concept-cloud-3d';
import { QueueImage } from './queue-image';

type BookOverviewCardProps = {
  title: string;
  latestJob: Job | null;
  latestJobStatus: string | null;
  deleting: boolean;
  onRequestDelete: () => void;
};

export function BookOverviewCard({ title, latestJob, latestJobStatus, deleting, onRequestDelete }: BookOverviewCardProps) {
  const latestJobPercent =
    latestJob && latestJob.totalPages > 0 ? Math.round((latestJob.processedPages / latestJob.totalPages) * 100) : 0;
  const latestJobEta = estimateJobRemainingLabel(latestJob);

  return (
    <Card className="border-white/10 bg-white/6 shadow-2xl shadow-black/20 backdrop-blur-xl">
      <CardHeader>
        <SectionHeading
          eyebrow="Book Workspace"
          title={title}
          description={latestJob ? `최근 작업 상태: ${latestJobStatus ?? latestJob.status}` : '아직 시작된 업로드 작업이 없습니다.'}
          actions={
            <>
              <NavButton href="/books" variant="secondary">
                목록으로
              </NavButton>
              <Button variant="destructive" onClick={onRequestDelete} disabled={deleting}>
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
              <StatusBadge status={latestJobStatus ?? latestJob.status} />
              <Badge variant="secondary">
                {latestJob.processedPages}/{latestJob.totalPages}
              </Badge>
              <Badge variant="secondary">실패 {latestJob.failedPages}</Badge>
            </div>
            <ProgressRow
              label="OCR 작업 진행"
              value={latestJobPercent}
              meta={[`${latestJob.processedPages}/${latestJob.totalPages} 페이지 처리`, latestJobEta].filter(Boolean).join(' · ')}
            />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function ActiveUploadCard({ activeUpload }: { activeUpload: UploadProgressState | null }) {
  if (!activeUpload) {
    return null;
  }

  return (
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
  );
}

type UploadFormsSectionProps = {
  zipFile: File | null;
  zipUpload: UploadProgressState;
  onZipSubmit: FormEventHandler<HTMLFormElement>;
  onZipFileChange: (file: File | null) => void;
  imageFiles: File[];
  imageUpload: UploadProgressState;
  onImageSubmit: FormEventHandler<HTMLFormElement>;
  onImageFilesChange: (files: File[]) => void;
};

export function UploadFormsSection({
  zipFile,
  zipUpload,
  onZipSubmit,
  onZipFileChange,
  imageFiles,
  imageUpload,
  onImageSubmit,
  onImageFilesChange
}: UploadFormsSectionProps) {
  return (
    <section className="grid gap-4 xl:grid-cols-2">
      <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileArchive className="size-5" /> ZIP 업로드
          </CardTitle>
          <CardDescription>압축 파일 내부 이미지를 자연 정렬로 수집해 OCR 큐에 넣습니다.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={onZipSubmit} className="space-y-4">
            <Input type="file" accept=".zip" onChange={(event) => onZipFileChange(event.target.files?.[0] ?? null)} />
            {zipFile ? <Badge variant="secondary">{zipFile.name}</Badge> : null}
            <Button type="submit" disabled={zipUpload.active || !zipFile}>
              {zipUpload.active ? '업로드 중...' : '업로드'}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ImagePlus className="size-5" /> 다중 이미지 업로드
          </CardTitle>
          <CardDescription>선택한 순서대로 업로드하고 서버에서 파일명을 기준으로 다시 정렬합니다.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={onImageSubmit} className="space-y-4">
            <Input
              type="file"
              accept="image/*"
              multiple
              onChange={(event) => onImageFilesChange(Array.from(event.target.files ?? []))}
            />
            {imageFiles.length > 0 ? <Badge variant="secondary">{imageFiles.length}개 파일 선택됨</Badge> : null}
            <Button type="submit" disabled={imageUpload.active || imageFiles.length === 0}>
              {imageUpload.active ? '업로드 중...' : '업로드'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </section>
  );
}

type SearchCardProps = {
  query: string;
  searchMode: 'keyword' | 'semantic';
  results: SearchResult[];
  onQueryChange: (value: string) => void;
  onSearchModeChange: (mode: 'keyword' | 'semantic') => void;
  onSearch: () => void;
};

export function SearchCard({
  query,
  searchMode,
  results,
  onQueryChange,
  onSearchModeChange,
  onSearch
}: SearchCardProps) {
  return (
    <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Search className="size-5" /> 검색
        </CardTitle>
        <CardDescription>의미검색은 페이지 임베딩 생성 후 사용할 수 있습니다.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Tabs value={searchMode} onValueChange={(value) => onSearchModeChange(value as 'keyword' | 'semantic')}>
          <TabsList className="bg-white/6">
            <TabsTrigger value="keyword">키워드</TabsTrigger>
            <TabsTrigger value="semantic">의미검색</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Input value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder="검색어" />
          <Button type="button" onClick={onSearch}>
            검색
          </Button>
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
          {results.length === 0 ? (
            <p className="text-sm text-muted-foreground">검색 결과가 여기에 표시됩니다.</p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

type ConceptCloudCardProps = {
  bookId: string;
  conceptCloud: ConceptCloud | null;
  conceptCloudTask: LlmTask | null;
  conceptCloudLoading: boolean;
  conceptCloudMessage: string | null;
  onRunConceptCloud: () => void;
};

export function ConceptCloudCard({
  bookId,
  conceptCloud,
  conceptCloudTask,
  conceptCloudLoading,
  conceptCloudMessage,
  onRunConceptCloud
}: ConceptCloudCardProps) {
  const showProgress =
    !!conceptCloudTask &&
    (conceptCloudTask.state !== 'IDLE' ||
      !!conceptCloudTask.message ||
      conceptCloudTask.total > 0 ||
      !!conceptCloudTask.updatedAt);

  return (
    <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
      <CardHeader className="space-y-5">
        <SectionHeading
          eyebrow="Concept Map"
          title="3D 워드 클라우드"
          description="현재 임베딩 인덱스를 기반으로 LLM이 핵심 개념을 추출하고, 유사 개념은 임베딩으로 병합해 3D 개념 구름으로 배치합니다."
          actions={
            <Button
              variant="secondary"
              onClick={onRunConceptCloud}
              disabled={conceptCloudLoading || conceptCloudTask?.state === 'RUNNING'}
            >
              <RefreshCcw className="mr-2 size-4" />
              {conceptCloudLoading || conceptCloudTask?.state === 'RUNNING' ? '개념 맵 생성 중...' : '개념 워드 클라우드 생성'}
            </Button>
          }
        />
        {showProgress ? (
          <ProgressRow
            label={`개념 맵: ${conceptCloudTask?.label ?? '대기 중'}`}
            value={taskPercent(conceptCloudTask)}
            meta={`${conceptCloudTask?.processed ?? 0}/${Math.max(conceptCloudTask?.total ?? 1, 1)} ${conceptCloudTask?.message ?? ''}`.trim()}
          />
        ) : null}
        {conceptCloudTask?.modelId ? <p className="text-sm text-muted-foreground">추출 모델: {conceptCloudTask.modelId}</p> : null}
        {conceptCloud?.embeddingModelId ? <p className="text-sm text-muted-foreground">병합 임베딩 모델: {conceptCloud.embeddingModelId}</p> : null}
        {conceptCloudMessage ? <p className="text-sm text-muted-foreground">{conceptCloudMessage}</p> : null}
      </CardHeader>
      <CardContent>
        {conceptCloud?.available ? (
          <ConceptCloud3D bookId={bookId} cloud={conceptCloud} />
        ) : (
          <div className="rounded-[2rem] border border-dashed border-white/10 bg-black/10 px-6 py-14 text-center">
            <p className="text-sm font-medium text-foreground">생성된 개념 워드 클라우드가 아직 없습니다.</p>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              페이지 임베딩 생성 이후 이 버튼을 실행하면 책의 핵심 개념과 연결 관계를 3D 시각화로 볼 수 있습니다.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type BookOutlineCardProps = {
  bookId: string;
  chapters: Chapter[];
  frontMatterChapters: Chapter[];
  bodyChapterGroups: BodyChapterGroup[];
  expandedMajors: Record<string, boolean>;
  onToggleMajorGroup: (majorTitle: string) => void;
  firstChapter: Chapter | null;
  repairTask: LlmTask | null;
  restructureTask: LlmTask | null;
  restoreTask: LlmTask | null;
  embeddingTask: LlmTask | null;
  showRepairTaskProgress: boolean;
  showRestoreTaskProgress: boolean;
  showRebuildTaskProgress: boolean;
  anyLlmTaskRunning: boolean;
  embeddingLoading: boolean;
  repairLoading: boolean;
  repairStopping: boolean;
  restoreLoading: boolean;
  restructureLoading: boolean;
  embeddingMessage: string | null;
  repairRollbackAvailable: boolean;
  repairMessage: string | null;
  restoreMessage: string | null;
  restructureMessage: string | null;
  onRunPageEmbedding: () => void;
  onRunMarkdownRepair: () => void;
  onStopMarkdownRepair: () => void;
  onDismissTaskProgress: (taskType: 'repair' | 'restore' | 'restructure') => void;
  onShowRepairSheet: () => void;
  onRequestRestore: () => void;
  onRunStructureRebuild: () => void;
};

export function BookOutlineCard({
  bookId,
  chapters,
  frontMatterChapters,
  bodyChapterGroups,
  expandedMajors,
  onToggleMajorGroup,
  firstChapter,
  repairTask,
  restructureTask,
  restoreTask,
  embeddingTask,
  showRepairTaskProgress,
  showRestoreTaskProgress,
  showRebuildTaskProgress,
  anyLlmTaskRunning,
  embeddingLoading,
  repairLoading,
  repairStopping,
  restoreLoading,
  restructureLoading,
  embeddingMessage,
  repairRollbackAvailable,
  repairMessage,
  restoreMessage,
  restructureMessage,
  onRunPageEmbedding,
  onRunMarkdownRepair,
  onStopMarkdownRepair,
  onDismissTaskProgress,
  onShowRepairSheet,
  onRequestRestore,
  onRunStructureRebuild
}: BookOutlineCardProps) {
  const showEmbeddingProgress =
    !!embeddingTask &&
    (embeddingTask.state !== 'IDLE' || !!embeddingTask.message || embeddingTask.total > 0 || !!embeddingTask.updatedAt);
  const embeddingProgressTask = showEmbeddingProgress ? embeddingTask : null;

  return (
    <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
      <CardHeader className="space-y-5">
        <SectionHeading
          eyebrow="Reading Flow"
          title="챕터 목차"
          description="수식 복구, 구조 정리, 페이지 임베딩은 자동이 아니라 각각 수동 실행입니다. 수식 복구와 구조 정리는 현재 설정된 LLM 모델을 사용하고, 별도 LLM 모델이 없으면 OCR 기본 모델을 사용합니다."
          actions={
            <>
              <Button variant="secondary" onClick={onRunMarkdownRepair} disabled={repairLoading || anyLlmTaskRunning}>
                <WandSparkles className="mr-2 size-4" />
                {repairLoading || repairTask?.state === 'RUNNING' ? 'LLM 수식 복구 중...' : 'LLM 수식/Markdown 복구 실행'}
              </Button>
              {repairTask?.state === 'RUNNING' ? (
                <Button variant="secondary" onClick={onStopMarkdownRepair} disabled={repairStopping}>
                  <Pause className="mr-2 size-4" />
                  {repairStopping ? '복구 중단 중...' : '복구 중단'}
                </Button>
              ) : null}
              {repairTask && repairTask.state !== 'IDLE' ? (
                <Button variant="secondary" onClick={onShowRepairSheet}>
                  <PanelBottomOpen className="mr-2 size-4" />
                  복구 진행 보기
                </Button>
              ) : null}
              <Button
                variant="secondary"
                onClick={onRequestRestore}
                disabled={restoreLoading || anyLlmTaskRunning || !repairRollbackAvailable}
              >
                <RotateCcw className="mr-2 size-4" />
                {restoreLoading || restoreTask?.state === 'RUNNING' ? '복원 중...' : 'LaTeX 복구 이전으로 되돌리기'}
              </Button>
              <Button variant="secondary" onClick={onRunStructureRebuild} disabled={restructureLoading || anyLlmTaskRunning}>
                <RefreshCcw className="mr-2 size-4" />
                {restructureLoading || restructureTask?.state === 'RUNNING' ? 'LLM 구조 정리 중...' : 'LLM 구조 정리 실행'}
              </Button>
              <Button
                variant="secondary"
                onClick={onRunPageEmbedding}
                disabled={embeddingLoading || embeddingTask?.state === 'RUNNING'}
              >
                <RefreshCcw className="mr-2 size-4" />
                {embeddingLoading || embeddingTask?.state === 'RUNNING' ? '페이지 임베딩 생성 중...' : '페이지 임베딩 생성'}
              </Button>
              {firstChapter ? (
                <NavButton href={`/books/${bookId}/chapters/${firstChapter.chapterOrder}`}>
                  <BookOpen className="mr-2 size-4" />
                  첫 챕터 열기
                </NavButton>
              ) : null}
            </>
          }
        />
        <div className="space-y-3">
          {repairTask && showRepairTaskProgress ? (
            <ProgressRow
              label={`수식/Markdown 복구: ${repairTask.label}`}
              value={taskPercent(repairTask)}
              meta={`${repairTask.processed}/${Math.max(repairTask.total, 1)} ${repairTask.message ?? ''}`.trim()}
              trailing={
                repairTask.state !== 'RUNNING' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-sm"
                    className="size-7 rounded-full"
                    onClick={() => onDismissTaskProgress('repair')}
                    aria-label="수식 복구 진행 바 닫기"
                  >
                    <X className="size-4" />
                  </Button>
                ) : null
              }
            />
          ) : null}
          {restoreTask && showRestoreTaskProgress ? (
            <ProgressRow
              label={`복원: ${restoreTask.label}`}
              value={taskPercent(restoreTask)}
              meta={`${restoreTask.processed}/${Math.max(restoreTask.total, 1)} ${restoreTask.message ?? ''}`.trim()}
              trailing={
                restoreTask.state !== 'RUNNING' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-sm"
                    className="size-7 rounded-full"
                    onClick={() => onDismissTaskProgress('restore')}
                    aria-label="복원 진행 바 닫기"
                  >
                    <X className="size-4" />
                  </Button>
                ) : null
              }
            />
          ) : null}
          {restructureTask && showRebuildTaskProgress ? (
            <ProgressRow
              label={`구조 정리: ${restructureTask.label}`}
              value={taskPercent(restructureTask)}
              meta={`${restructureTask.processed}/${Math.max(restructureTask.total, 1)} ${restructureTask.message ?? ''}`.trim()}
              trailing={
                restructureTask.state !== 'RUNNING' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-sm"
                    className="size-7 rounded-full"
                    onClick={() => onDismissTaskProgress('restructure')}
                    aria-label="구조 정리 진행 바 닫기"
                  >
                    <X className="size-4" />
                  </Button>
                ) : null
              }
            />
          ) : null}
          {embeddingProgressTask ? (
            <ProgressRow
              label={`페이지 임베딩: ${embeddingProgressTask.label}`}
              value={taskPercent(embeddingProgressTask)}
              meta={`${embeddingProgressTask.processed}/${Math.max(embeddingProgressTask.total, 1)} ${embeddingProgressTask.message ?? ''}`.trim()}
            />
          ) : null}
        </div>
        {embeddingTask?.modelId ? <p className="text-sm text-muted-foreground">임베딩 모델: {embeddingTask.modelId}</p> : null}
        {embeddingMessage ? <p className="text-sm text-muted-foreground">{embeddingMessage}</p> : null}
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
                {frontMatterChapters.length > 0 ? (
                  frontMatterChapters.map((chapter) => <ChapterLink key={chapter.id} bookId={bookId} chapter={chapter} />)
                ) : (
                  <p className="text-sm text-muted-foreground">항목 없음</p>
                )}
              </div>
            </div>
            <div className="space-y-3">
              <p className="text-xs font-medium uppercase tracking-[0.22em] text-muted-foreground">Body</p>
              <div className="space-y-3">
                {bodyChapterGroups.length > 0 ? (
                  bodyChapterGroups.map((group, index) => {
                    const expanded = expandedMajors[group.majorTitle] ?? index === 0;
                    return (
                      <div key={group.majorTitle} className="rounded-3xl border border-white/8 bg-white/4 p-3">
                        <button
                          type="button"
                          onClick={() => onToggleMajorGroup(group.majorTitle)}
                          aria-expanded={expanded}
                          className="flex w-full items-center justify-between gap-3 text-left"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-foreground">{group.majorTitle}</p>
                            <p className="text-xs text-muted-foreground">{group.chapters.length}개 소단원</p>
                          </div>
                          {expanded ? (
                            <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                          )}
                        </button>
                        {expanded ? (
                          <div className="mt-3 space-y-2">
                            {group.chapters.map((chapter) => (
                              <ChapterLink
                                key={chapter.id}
                                bookId={bookId}
                                chapter={{ ...chapter, title: chapter.subTitle }}
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                ) : (
                  <p className="text-sm text-muted-foreground">항목 없음</p>
                )}
              </div>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type BookJobsCardProps = {
  jobs: Job[];
  optimisticJobStatus: Record<string, string>;
  jobActionLoading: string | null;
  jobFeedback: Record<string, string>;
  activeQueueJobId: string | null;
  onRequestJobAction: (jobId: string, action: JobAction) => void;
  onToggleQueue: (jobId: string) => void;
};

export function BookJobsCard({
  jobs,
  optimisticJobStatus,
  jobActionLoading,
  jobFeedback,
  activeQueueJobId,
  onRequestJobAction,
  onToggleQueue
}: BookJobsCardProps) {
  return (
    <Card className="border-white/10 bg-card/92 shadow-xl shadow-black/20">
      <CardHeader>
        <CardTitle>업로드 작업 목록</CardTitle>
        <CardDescription>각 작업의 진행 상태와 실시간 OCR 큐를 책 단위에서 확인합니다.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {jobs.length === 0 ? <p className="text-sm text-muted-foreground">등록된 작업이 없습니다.</p> : null}
        {jobs.map((job) => {
          const effectiveStatus = optimisticJobStatus[job.id] ?? job.status;
          const isBusy = jobActionLoading !== null;
          const percent = job.totalPages > 0 ? Math.round((job.processedPages / job.totalPages) * 100) : 0;
          const jobEta = estimateJobRemainingLabel({ ...job, status: effectiveStatus });

          return (
            <Card key={job.id} className="border-white/8 bg-white/4 shadow-none">
              <CardHeader className="space-y-4">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="space-y-2">
                    <CardTitle className="break-all text-lg tracking-tight">{job.id}</CardTitle>
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={effectiveStatus} />
                      <Badge variant="secondary">
                        {job.processedPages}/{job.totalPages}
                      </Badge>
                      <Badge variant="secondary">실패 {job.failedPages}</Badge>
                      {job.latestRecovery ? <Badge variant="secondary">자동 복구됨</Badge> : null}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isBusy || !['PENDING', 'PROCESSING'].includes(effectiveStatus)}
                      onClick={() => onRequestJobAction(job.id, 'halt')}
                    >
                      <Pause className="mr-2 size-4" />
                      중단
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={
                        isBusy ||
                        ['PENDING', 'PROCESSING', 'HALT_REQUESTED'].includes(effectiveStatus) ||
                        effectiveStatus === 'COMPLETED'
                      }
                      onClick={() => onRequestJobAction(job.id, 'restart')}
                    >
                      <Play className="mr-2 size-4" />
                      이어받기
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isBusy || effectiveStatus === 'DELETING'}
                      onClick={() => onRequestJobAction(job.id, 'delete')}
                    >
                      <Trash2 className="mr-2 size-4" />
                      삭제
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => onToggleQueue(job.id)} disabled={isBusy}>
                      <PanelBottomOpen className="mr-2 size-4" />
                      {activeQueueJobId === job.id ? '실시간 OCR 큐 닫기' : '실시간 OCR 큐 열기'}
                    </Button>
                  </div>
                </div>
                <ProgressRow
                  label="작업 진행률"
                  value={percent}
                  meta={[`${job.processedPages}/${job.totalPages} 페이지 · 실패 ${job.failedPages}`, jobEta, jobFeedback[job.id]].filter(Boolean).join(' · ')}
                />
                {job.latestRecovery ? (
                  <p className="text-xs text-amber-200">
                    자동 복구: {new Date(job.latestRecovery.at).toLocaleString()} · {job.latestRecovery.fromStatus ?? 'PROCESSING'} 상태가{' '}
                    {job.latestRecovery.errorCode ?? 'WORKER_RECOVERY_STALE'}로 정리됨
                  </p>
                ) : null}
                {job.failureReasons && job.failureReasons.length > 0 ? (
                  <div className="space-y-1 rounded-2xl bg-black/20 px-3 py-3 text-xs text-amber-100">
                    <p className="font-medium text-amber-200">실패 이유</p>
                    {job.failureReasons.map((failure, index) => (
                      <p key={`${job.id}-failure-${index}`} className="break-all">
                        {failure.pageOrder ? `p.${failure.pageOrder}` : 'job'}
                        {failure.sourcePath ? ` · ${failure.sourcePath}` : ''} · {failure.reason}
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
  );
}

type JobQueueSheetProps = {
  bookId: string;
  open: boolean;
  activeQueueJob: Job | null;
  activeQueueJobStatus: string | null;
  pages: JobPage[];
  visibleQueueImages: Record<string, boolean>;
  visibleQueueOutputs: Record<string, boolean>;
  onOpenChange: (open: boolean) => void;
  onSetAllQueueImages: (open: boolean) => void;
  onSetAllQueueOutputs: (open: boolean) => void;
  onToggleQueueImage: (pageId: string) => void;
  onToggleQueueOutput: (pageId: string) => void;
};

export function JobQueueSheet({
  bookId,
  open,
  activeQueueJob,
  activeQueueJobStatus,
  pages,
  visibleQueueImages,
  visibleQueueOutputs,
  onOpenChange,
  onSetAllQueueImages,
  onSetAllQueueOutputs,
  onToggleQueueImage,
  onToggleQueueOutput
}: JobQueueSheetProps) {
  const activeQueueJobEta = estimateJobRemainingLabel(activeQueueJob ? { ...activeQueueJob, status: activeQueueJobStatus ?? activeQueueJob.status } : null);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex h-full w-full flex-col border-white/10 bg-card/96 p-0 sm:max-w-4xl">
        {activeQueueJob ? (
          <>
            <SheetHeader className="shrink-0 space-y-4 border-b border-white/8 px-6 py-5">
              <SheetTitle>실시간 OCR 큐</SheetTitle>
              <SheetDescription className="break-all">
                job {activeQueueJob.id} · {activeQueueJobStatus ?? activeQueueJob.status}
              </SheetDescription>
              <ProgressRow
                label="작업 진행률"
                value={activeQueueJob.totalPages > 0 ? Math.round((activeQueueJob.processedPages / activeQueueJob.totalPages) * 100) : 0}
                meta={[
                  `${activeQueueJob.processedPages}/${activeQueueJob.totalPages} 페이지 · 실패 ${activeQueueJob.failedPages}`,
                  activeQueueJobEta
                ]
                  .filter(Boolean)
                  .join(' · ')}
              />
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={() => onSetAllQueueImages(true)}>
                  이미지 전체 펼치기
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => onSetAllQueueImages(false)}>
                  이미지 전체 접기
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => onSetAllQueueOutputs(true)}>
                  출력 전체 펼치기
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => onSetAllQueueOutputs(false)}>
                  출력 전체 접기
                </Button>
              </div>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
              <div className="space-y-4 pb-6">
                {pages.map((page) => (
                  <Card key={page.id} className="border-white/8 bg-card/80 shadow-none">
                    <CardHeader className="space-y-1.5 px-4 py-3">
                      <div className="flex flex-col gap-1.5 md:flex-row md:items-center md:justify-between">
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
                              className="h-8 px-2.5 text-xs"
                              onClick={() => onToggleQueueImage(page.id)}
                            >
                              {visibleQueueImages[page.id] ? <EyeOff className="mr-2 size-4" /> : <Eye className="mr-2 size-4" />}
                              {visibleQueueImages[page.id] ? '이미지 숨기기' : '이미지 보기'}
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            className="h-8 px-2.5 text-xs"
                            onClick={() => onToggleQueueOutput(page.id)}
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
                      <CardContent
                        className={`grid gap-3 px-4 pb-4 pt-0 ${visibleQueueImages[page.id] && visibleQueueOutputs[page.id] ? 'lg:grid-cols-[240px_minmax(0,1fr)]' : ''}`}
                      >
                        {visibleQueueImages[page.id] ? (
                          <div className="space-y-2">
                            {page.imageKey ? (
                              <QueueImage
                                path={`/books/${bookId}/jobs/${activeQueueJob.id}/pages/${page.pageOrder}/image`}
                                alt={`page-${page.pageOrder}`}
                              />
                            ) : (
                              <p className="text-sm text-muted-foreground">이미지 준비 중...</p>
                            )}
                          </div>
                        ) : null}
                        {visibleQueueOutputs[page.id] ? (
                          <div className="ocr-preview min-w-0 text-sm">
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
                {pages.length === 0 ? <p className="text-sm text-muted-foreground">아직 페이지가 준비되지 않았습니다.</p> : null}
              </div>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

type RepairProgressSheetProps = {
  open: boolean;
  repairPages: RepairPage[];
  onOpenChange: (open: boolean) => void;
};

export function RepairProgressSheet({ open, repairPages, onOpenChange }: RepairProgressSheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex h-full w-full flex-col border-white/10 bg-card/96 p-0 sm:max-w-3xl">
        <div className="flex min-h-0 flex-1 flex-col">
          <SheetHeader className="shrink-0 space-y-4 border-b border-white/8 px-6 py-5">
            <SheetTitle>LLM 수식/Markdown 복구</SheetTitle>
            <SheetDescription>페이지별 복구 상태와 렌더 검증 결과를 표시합니다.</SheetDescription>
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
                      <Badge variant="secondary">
                        {page.attempt}/{page.maxAttempts}
                      </Badge>
                      <span className="text-sm text-muted-foreground">{page.sourcePath}</span>
                    </div>
                  </CardHeader>
                  {page.message || page.streamText ? (
                    <CardContent className="pt-0">
                      {page.message ? <p className="text-sm text-muted-foreground">{page.message}</p> : null}
                      {page.streamText ? (
                        <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-black/30 p-3 text-xs leading-6 text-foreground">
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
  );
}
