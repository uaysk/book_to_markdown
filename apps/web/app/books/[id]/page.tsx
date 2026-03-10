'use client';

import { Card, CardContent } from '@book2md/ui';
import { AppShell } from '@/app/components/app-shell';
import { ConfirmDialog } from '@/app/components/confirm-dialog';
import {
  ActiveUploadCard,
  BookJobsCard,
  BookOutlineCard,
  BookOverviewCard,
  ConceptCloudCard,
  JobQueueSheet,
  RepairProgressSheet,
  SearchCard,
  UploadFormsSection
} from './book-detail-sections';
import { useBookDetailController } from './use-book-detail-controller';

export default function BookDetailPage() {
  const {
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
    dismissTaskProgress,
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
    repairRollbackAvailable,
    repairSheetOpen,
    repairStopping,
    repairTask,
    showRebuildTaskProgress,
    showRepairTaskProgress,
    showRestoreTaskProgress,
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
    runConceptCloud,
    restoreMarkdownRepair,
    runJobAction,
    runMarkdownRepair,
    runPageEmbedding,
    runStructureRebuild,
    setAllQueueImages,
    setAllQueueOutputs,
    stopMarkdownRepair
  } = useBookDetailController();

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
      <BookOverviewCard
        title={book.title}
        latestJob={latestJob}
        latestJobStatus={latestJob ? optimisticJobStatus[latestJob.id] ?? latestJob.status : null}
        deleting={deleting}
        onRequestDelete={() =>
          requestConfirmation({
            title: '책 삭제',
            description: `'${book.title}' 책을 삭제할까요? 이 작업은 되돌릴 수 없습니다.`,
            confirmLabel: '삭제',
            confirmVariant: 'destructive',
            action: removeBook
          })
        }
      />

      {error ? (
        <Card className="border-destructive/30 bg-destructive/10">
          <CardContent className="p-5 text-sm text-destructive">{error}</CardContent>
        </Card>
      ) : null}

      <ActiveUploadCard activeUpload={activeUpload} />
      <UploadFormsSection
        zipFile={zipFile}
        zipUpload={zipUpload}
        onZipSubmit={uploadZip}
        onZipFileChange={setZipFile}
        imageFiles={imageFiles}
        imageUpload={imageUpload}
        onImageSubmit={uploadImages}
        onImageFilesChange={setImageFiles}
      />
      <SearchCard
        query={query}
        searchMode={searchMode}
        results={results}
        onQueryChange={setQuery}
        onSearchModeChange={setSearchMode}
        onSearch={search}
      />
      <ConceptCloudCard
        bookId={book.id}
        conceptCloud={conceptCloud}
        conceptCloudTask={conceptCloudTask}
        conceptCloudLoading={conceptCloudLoading}
        conceptCloudMessage={conceptCloudMessage}
        onRunConceptCloud={runConceptCloud}
      />
      <BookOutlineCard
        bookId={book.id}
        chapters={chapters}
        frontMatterChapters={frontMatterChapters}
        bodyChapterGroups={bodyChapterGroups}
        expandedMajors={expandedMajors}
        onToggleMajorGroup={toggleMajorGroup}
        firstChapter={firstChapter}
        repairTask={repairTask}
        restructureTask={restructureTask}
        restoreTask={restoreTask}
        embeddingTask={embeddingTask}
        showRepairTaskProgress={showRepairTaskProgress}
        showRestoreTaskProgress={showRestoreTaskProgress}
        showRebuildTaskProgress={showRebuildTaskProgress}
        anyLlmTaskRunning={anyLlmTaskRunning}
        embeddingLoading={embeddingLoading}
        repairLoading={repairLoading}
        repairStopping={repairStopping}
        restoreLoading={restoreLoading}
        restructureLoading={restructureLoading}
        embeddingMessage={embeddingMessage}
        repairRollbackAvailable={repairRollbackAvailable}
        repairMessage={repairMessage}
        restoreMessage={restoreMessage}
        restructureMessage={restructureMessage}
        onRunPageEmbedding={runPageEmbedding}
        onRunMarkdownRepair={runMarkdownRepair}
        onStopMarkdownRepair={stopMarkdownRepair}
        onDismissTaskProgress={dismissTaskProgress}
        onShowRepairSheet={() => setRepairSheetOpen(true)}
        onRequestRestore={() =>
          requestConfirmation({
            title: '복구 롤백',
            description: '가장 최근의 LLM 수식/Markdown 복구 이전 상태로 되돌릴까요?',
            confirmLabel: '되돌리기',
            confirmVariant: 'outline',
            action: restoreMarkdownRepair
          })
        }
        onRunStructureRebuild={runStructureRebuild}
      />
      <BookJobsCard
        jobs={book.uploadJobs ?? []}
        optimisticJobStatus={optimisticJobStatus}
        jobActionLoading={jobActionLoading}
        jobFeedback={jobFeedback}
        activeQueueJobId={activeQueueJobId}
        onRequestJobAction={(jobId, action) => {
          if (action === 'halt') {
            requestConfirmation({
              title: '작업 중단',
              description: '이 작업을 같은 job 상태로 멈춥니다. 나중에 이어받을 수 있습니다.',
              confirmLabel: '중단',
              confirmVariant: 'outline',
              action: () => runJobAction(jobId, action)
            });
            return;
          }

          if (action === 'restart') {
            requestConfirmation({
              title: '작업 이어받기',
              description: '실패한 이미지와 아직 완료되지 않은 이미지만 같은 job에서 이어서 진행합니다.',
              confirmLabel: '이어받기',
              action: () => runJobAction(jobId, action)
            });
            return;
          }

          requestConfirmation({
            title: '작업 삭제',
            description:
              '이 작업을 삭제할까요? 진행 중인 OCR 요청도 중단하고 연결된 이미지/Markdown 산출물도 함께 삭제합니다.',
            confirmLabel: '작업 삭제',
            confirmVariant: 'destructive',
            action: () => runJobAction(jobId, action)
          });
        }}
        onToggleQueue={toggleQueue}
      />
      <JobQueueSheet
        bookId={book.id}
        open={!!activeQueueJobId}
        activeQueueJob={activeQueueJob}
        activeQueueJobStatus={
          activeQueueJob ? optimisticJobStatus[activeQueueJob.id] ?? activeQueueJob.status : null
        }
        pages={activeQueueJob ? pagesByJob[activeQueueJob.id] ?? [] : []}
        visibleQueueImages={visibleQueueImages}
        visibleQueueOutputs={visibleQueueOutputs}
        onOpenChange={(open) => {
          if (!open) {
            closeQueue();
          }
        }}
        onSetAllQueueImages={setAllQueueImages}
        onSetAllQueueOutputs={setAllQueueOutputs}
        onToggleQueueImage={toggleQueueImage}
        onToggleQueueOutput={toggleQueueOutput}
      />
      <RepairProgressSheet
        open={repairSheetOpen}
        repairPages={repairPages}
        onOpenChange={setRepairSheetOpen}
      />
      <ConfirmDialog
        open={!!confirmState}
        onOpenChange={(open) => {
          if (!open && !confirmPending) {
            clearConfirmation();
          }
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
