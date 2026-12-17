import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@/lib/router";
import { cn, formatDate, formatTokens, relativeTime } from "../lib/utils";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { InlineEditor } from "../components/InlineEditor";
import { CommentThread } from "../components/CommentThread";
import { IssueDocumentsSection } from "../components/IssueDocumentsSection";
import { DataGraphContextPanel } from "../components/DataGraphContextPanel";
import { openWorkProductInBrowser } from "../lib/workProductOpen";
import { IssueProperties } from "../components/IssueProperties";
import { LiveRunWidget } from "../components/LiveRunWidget";
import { ScrollToBottom } from "../components/ScrollToBottom";
import { StatusIcon } from "../components/StatusIcon";
import { PriorityIcon } from "../components/PriorityIcon";
import { StatusBadge } from "../components/StatusBadge";
import { Identity } from "../components/Identity";
import { PageSkeleton } from "../components/PageSkeleton";
import { IssueHeaderActions, IssueIdBadge } from "../components/IssueHeaderActions";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Activity as ActivityIcon,
  ChevronDown,
  ChevronRight,
  EyeOff,
  Hexagon,
  ListTree,
  MessageSquare,
} from "lucide-react";
import { useIssueDetailState } from "../components/issue-detail/useIssueDetailState";
import { IssueActivityTimeline } from "../components/issue-detail/IssueActivityTimeline";
import {
  fileBaseName,
  isMarkdownFile,
  slugifyDocumentKey,
  titleizeFilename,
} from "../components/issue-detail/issue-detail-utils";
import {
  IssueAttachmentUploadControl,
  IssueAttachmentsSection,
} from "../components/issue-detail/IssueAttachmentsSection";

export function IssueDetail() {
  const {
    issueId,
    canWrite,
    writeRequiredTitle,
    selectedCompanyId,
    invalidateIssue,
    panelVisible,
    setPanelVisible,
    openNewIssue,
    pushToast,
    navigate,
    location,
    detailTab,
    setDetailTab,
    issue,
    isLoading,
    error,
    comments,
    activity,
    liveRuns,
    activeRun,
    hasLiveRuns,
    linkedRuns,
    timelineRuns,
    linkedApprovals,
    workProducts,
    attachments,
    sourceBreadcrumb,
    allIssues,
    allIssuesError,
    session,
    projects,
    agentMap,
    mentionOptions,
    childIssues,
    commentReassignOptions,
    actualAssigneeValue,
    suggestedAssigneeValue,
    commentsWithRunMeta,
    issueCostSummary,
    updateIssue,
    addComment,
    addCommentAndReassign,
    updateIssueProperties,
  } = useIssueDetailState();

  // [연결 맥락] 기본 접힘 — 열 때만 DataGraphContextPanel을 마운트해 기본 로드에서 2-hop 탐색 쿼리가 발생하지 않게 한다.
  const [showDataGraphContext, setShowDataGraphContext] = useState(false);
  const [mobilePropsOpen, setMobilePropsOpen] = useState(false);
  const [secondaryOpen, setSecondaryOpen] = useState({ approvals: false, workProducts: true });
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentDragActive, setAttachmentDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queryClient = useQueryClient();

  // 첨부 업로드/삭제·마크다운 문서 가져오기 변이 — 훅의 invalidateIssue로 목록을 갱신한다.
  const uploadAttachment = useMutation({
    mutationFn: async (file: File) => {
      if (!selectedCompanyId) throw new Error("No company selected");
      return issuesApi.uploadAttachment(selectedCompanyId, issueId!, file);
    },
    onSuccess: () => {
      setAttachmentError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.attachments(issueId!) });
      invalidateIssue();
    },
    onError: (err) => setAttachmentError(err instanceof Error ? err.message : "Upload failed"),
  });
  const importMarkdownDocument = useMutation({
    mutationFn: async (file: File) => {
      const baseName = fileBaseName(file.name);
      const key = slugifyDocumentKey(baseName);
      const existing = (issue?.documentSummaries ?? []).find((doc) => doc.key === key) ?? null;
      const body = await file.text();
      const inferredTitle = titleizeFilename(baseName);
      const nextTitle = existing?.title ?? inferredTitle ?? null;
      return issuesApi.upsertDocument(issueId!, key, {
        title: key === "plan" ? null : nextTitle,
        format: "markdown",
        body,
        baseRevisionId: existing?.latestRevisionId ?? null,
      });
    },
    onSuccess: () => {
      setAttachmentError(null);
      invalidateIssue();
    },
    onError: (err) => setAttachmentError(err instanceof Error ? err.message : "Document import failed"),
  });
  const deleteAttachment = useMutation({
    mutationFn: (attachmentId: string) => issuesApi.deleteAttachment(attachmentId),
    onSuccess: () => {
      setAttachmentError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.attachments(issueId!) });
      invalidateIssue();
    },
    onError: (err) => setAttachmentError(err instanceof Error ? err.message : "Delete failed"),
  });

  // Markdown files become documents; everything else uploads as an attachment (sequential, picked order preserved).
  const importOrUpload = async (files: FileList | null) => {
    if (!canWrite) return; // [RBAC] 첨부 업로드는 쓰기 권한 필요.
    for (const file of Array.from(files ?? [])) {
      await (isMarkdownFile(file) ? importMarkdownDocument.mutateAsync(file) : uploadAttachment.mutateAsync(file));
    }
  };
  const handleFilePicked = async (evt: ChangeEvent<HTMLInputElement>) => {
    await importOrUpload(evt.target.files);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };
  const handleAttachmentDrop = async (evt: DragEvent<HTMLDivElement>) => {
    evt.preventDefault();
    setAttachmentDragActive(false);
    await importOrUpload(evt.dataTransfer.files);
  };

  if (isLoading) {
    return (
      <div aria-busy="true">
        <span className="sr-only" aria-live="polite">Loading...</span>
        <PageSkeleton variant="detail" />
      </div>
    );
  }
  if (error) return <p role="alert" className="text-sm text-destructive">{error.message}</p>;
  if (!issue) return null;

  // Ancestors are returned oldest-first from the server (root at end, immediate parent at start)
  const ancestors = issue.ancestors ?? [];
  const attachmentList = attachments ?? [];
  const hasAttachments = attachmentList.length > 0;
  const attachmentUploadButton = (
    <IssueAttachmentUploadControl
      fileInputRef={fileInputRef}
      onFilePicked={handleFilePicked}
      canWrite={canWrite}
      uploadPending={uploadAttachment.isPending}
      importPending={importMarkdownDocument.isPending}
      writeRequiredTitle={writeRequiredTitle}
      dragActive={attachmentDragActive}
    />
  );

  const metricLabel = "text-[10px] uppercase tracking-[0.08em]";
  const projectName = (projects ?? []).find((p) => p.id === issue.projectId)?.name ?? issue.projectId?.slice(0, 8) ?? "none";
  const issueDisplayId = issue.identifier ?? issue.id.slice(0, 8);

  return (
    <div className="space-y-3 tabular-nums">
      {/* 48px detail header — full-bleed inside <main> padding, sticky within the desktop scroll container. */}
      <header className="-mx-4 -mt-4 flex h-12 items-center gap-2 border-b border-border bg-card/95 px-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:border-border dark:bg-card/95 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] md:sticky md:top-0 md:z-10 md:-mx-6 md:-mt-6 md:px-6">
        <nav aria-label="Work item breadcrumb" className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Link to={sourceBreadcrumb.href} state={location.state} className="shrink-0 hover:text-foreground">{sourceBreadcrumb.label}</Link>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground">/</span>
          <IssueIdBadge displayId={issueDisplayId} onCopied={() => pushToast({ title: `Copied ${issueDisplayId}`, tone: "success" })} />
        </nav>
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {/* [RBAC] 상태·우선순위 변경은 쓰기 권한 필요 — 읽기 전용은 표시만. */}
          <StatusIcon status={issue.status} onChange={canWrite ? (status) => updateIssue.mutate({ status }) : undefined} />
          <PriorityIcon priority={issue.priority} onChange={canWrite ? (priority) => updateIssue.mutate({ priority }) : undefined} />
          <div className="min-w-0 flex-1 truncate">
            {canWrite ? (
              <InlineEditor value={issue.title} onSave={(title) => updateIssue.mutateAsync({ title })} as="h2"
                className="inline text-sm font-semibold text-foreground" />
            ) : (
              <h2 className="inline text-sm font-semibold text-foreground" title={writeRequiredTitle}>{issue.title}</h2>
            )}
          </div>
        </div>
        <StatusBadge status={issue.status} />
        {hasLiveRuns && (
          <span aria-live="polite" className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-cyan-600/30 dark:border-cyan-400/30 bg-cyan-500/10 dark:bg-cyan-400/10 px-2 py-0.5 text-[10px] font-semibold text-cyan-700 dark:text-cyan-300">
            <span className="h-1.5 w-1.5 rounded-full bg-cyan-500 animate-pulse dark:bg-cyan-400" aria-hidden="true" />
            실행 중
          </span>
        )}
        <IssueHeaderActions
          displayId={issueDisplayId}
          title={issue.title}
          description={issue.description}
          canWrite={canWrite}
          writeRequiredTitle={writeRequiredTitle}
          panelVisible={panelVisible}
          showIdBadge={false}
          onCreateSubItem={() => openNewIssue({ parentId: issue.id, projectId: issue.projectId ?? undefined })}
          onOpenMobileProps={() => setMobilePropsOpen(true)}
          onShowPanel={() => setPanelVisible(true)}
          onHideIssue={() => updateIssue.mutate({ hiddenAt: new Date().toISOString() }, { onSuccess: () => navigate("/issues/all") })}
          onNotify={(title) => pushToast({ title, tone: "success" })}
        />
      </header>

      {issue.hiddenAt && (
        <div aria-live="polite" className="flex items-center gap-2 rounded-lg border border-rose-600/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-600 dark:text-rose-400">
          <EyeOff className="h-4 w-4 shrink-0" />
          This work item is hidden
        </div>
      )}

      {/* Parent chain (oldest → immediate parent); the current item is the header title. */}
      {ancestors.length > 0 && (
        <nav aria-label="Parent work items" className="flex items-center gap-1 overflow-hidden whitespace-nowrap text-xs text-muted-foreground">
          {[...ancestors].reverse().map((ancestor) => (
            <span key={ancestor.id} className="flex min-w-0 items-center gap-1">
              <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
              <Link to={`/issues/${ancestor.identifier ?? ancestor.id}`} state={location.state} title={ancestor.title} className="truncate hover:text-foreground">{ancestor.title}</Link>
            </span>
          ))}
        </nav>
      )}

      {/* 1-row key-metric summary strip (secondary cells fold below sm; the row never wraps or widens the page). */}
      <div className="cockpit-strip tactile-card w-full gap-0 overflow-hidden rounded-xl border-border bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] dark:border-border dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]" role="group" aria-label="Work item summary">
        {issue.projectId ? (
          <Link to={`/projects/${issue.projectId}`} className="cockpit-cell min-w-0 hover:text-foreground">
            <Hexagon className="h-3 w-3 shrink-0" /><span className={metricLabel}>Project</span><b className="truncate" title={projectName}>{projectName}</b>
          </Link>
        ) : (
          <span className="cockpit-cell"><Hexagon className="h-3 w-3 shrink-0" /><span className={metricLabel}>Project</span><b>none</b></span>
        )}
        {(issue.labels ?? []).slice(0, 4).map((label) => (
          <span key={label.id} className="cockpit-cell hidden sm:inline-flex">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: label.color }} /><b>{label.name}</b>
          </span>
        ))}
        {(issue.labels ?? []).length > 4 && <span className="cockpit-cell hidden sm:inline-flex">+{(issue.labels ?? []).length - 4}</span>}
        <span className="cockpit-cell"><span className={metricLabel}>실행</span><b>{(linkedRuns ?? []).length}</b></span>
        <span className="cockpit-cell"><span className={metricLabel}>비용</span><b>{issueCostSummary.hasCost ? `$${issueCostSummary.cost.toFixed(4)}` : "—"}</b></span>
        <span className="cockpit-cell hidden sm:inline-flex"><span className={metricLabel}>토큰</span><b>{issueCostSummary.hasTokens ? formatTokens(issueCostSummary.totalTokens) : "—"}</b></span>
        <span className="cockpit-cell hidden sm:inline-flex"><span className={metricLabel}>Comments</span><b>{(comments ?? []).length}</b></span>
        <span className="cockpit-cell hidden sm:inline-flex"><span className={metricLabel}>Sub-items</span><b>{allIssues === undefined ? "—" : childIssues.length}</b></span>
        <span className="cockpit-cell"><span className={metricLabel}>Updated</span><b>{relativeTime(issue.updatedAt)}</b></span>
        <span className="cockpit-cell hidden sm:inline-flex"><span className={metricLabel}>Created</span><b>{formatDate(issue.createdAt)}</b></span>
      </div>

      <section className="tactile-card max-h-[38dvh] overflow-y-auto overflow-x-hidden border-border bg-card dark:border-border dark:bg-card px-3 py-2" tabIndex={0} role="region" aria-label="Issue description">
        {/* [RBAC] 설명 수정·이미지 첨부는 쓰기 권한 필요 — 읽기 전용은 표시만. */}
        {canWrite ? (
          <InlineEditor
            value={issue.description ?? ""}
            onSave={(description) => updateIssue.mutateAsync({ description })}
            as="p"
            className="whitespace-pre-wrap break-words text-[15px] leading-7 text-foreground"
            placeholder="Add a description..."
            multiline
            mentions={mentionOptions}
            imageUploadHandler={async (file) => {
              const attachment = await uploadAttachment.mutateAsync(file);
              return attachment.contentPath;
            }}
          />
        ) : (
          <p className="whitespace-pre-wrap break-words text-[15px] leading-7 text-foreground" title={writeRequiredTitle}>
            {issue.description || "—"}
          </p>
        )}
      </section>

      <IssueDocumentsSection
        issue={issue}
        canDeleteDocuments={canWrite && Boolean(session?.user?.id)}
        mentions={mentionOptions}
        imageUploadHandler={async (file) => {
          const attachment = await uploadAttachment.mutateAsync(file);
          return attachment.contentPath;
        }}
        extraActions={!hasAttachments ? attachmentUploadButton : undefined}
      />

      <Collapsible
        open={showDataGraphContext}
        onOpenChange={setShowDataGraphContext}
        className="tactile-card border-border bg-card dark:border-border dark:bg-card"
      >
        <CollapsibleTrigger className="flex w-full items-center justify-between px-3 py-2 text-left">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">연결 맥락 (Data Graph · 2-hop)</span>
          <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", showDataGraphContext && "rotate-180")} />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="border-t border-border px-3 py-2 dark:border-border">
            <DataGraphContextPanel
              companyId={issue.companyId}
              seedKind="issue"
              seedId={issue.id}
              maxHops={2}
              includeContextPack={true}
            />
          </div>
        </CollapsibleContent>
      </Collapsible>

      <IssueAttachmentsSection
        attachments={attachmentList}
        attachmentError={attachmentError}
        canWrite={canWrite}
        writeRequiredTitle={writeRequiredTitle}
        deletePending={deleteAttachment.isPending}
        onDelete={(attachmentId) => deleteAttachment.mutate(attachmentId)}
        setDragActive={setAttachmentDragActive}
        onDropFiles={handleAttachmentDrop}
        uploadControl={attachmentUploadButton}
        headingClassName="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
        metadataClassName="font-mono text-[11px] text-muted-foreground"
      />

      <Tabs value={detailTab} onValueChange={setDetailTab} className="space-y-3">
        {/* 32px cockpit toolbar with hairline tabs. */}
        <div className="cockpit-toolbar tactile-card h-auto min-h-8 flex-wrap rounded-xl border-border bg-card px-1.5 py-1 dark:border-border dark:bg-card">
        <TabsList variant="line" className="h-7 shrink-0">
          <TabsTrigger value="comments" className="gap-1.5 text-xs">
            <MessageSquare className="h-3.5 w-3.5" />
            Comments
          </TabsTrigger>
          <TabsTrigger value="subissues" className="gap-1.5 text-xs">
            <ListTree className="h-3.5 w-3.5" />
            Sub-items
          </TabsTrigger>
          <TabsTrigger value="activity" className="gap-1.5 text-xs">
            <ActivityIcon className="h-3.5 w-3.5" />
            Activity
          </TabsTrigger>
        </TabsList>
        </div>

        <TabsContent value="comments">
          <CommentThread
            comments={commentsWithRunMeta}
            linkedRuns={timelineRuns}
            companyId={issue.companyId}
            projectId={issue.projectId}
            issueStatus={issue.status}
            agentMap={agentMap}
            draftKey={`paperwork:issue-comment-draft:${issue.id}`}
            enableReassign
            reassignOptions={commentReassignOptions}
            currentAssigneeValue={actualAssigneeValue}
            suggestedAssigneeValue={suggestedAssigneeValue}
            mentions={mentionOptions}
            readOnly={!canWrite}
            timelineClassName="max-h-[min(36rem,52dvh)] overflow-y-auto pr-2"
            onAdd={async (body, reopen, reassignment) => {
              if (reassignment) {
                await addCommentAndReassign.mutateAsync({ body, reopen, reassignment });
                return;
              }
              await addComment.mutateAsync({ body, reopen });
            }}
            imageUploadHandler={async (file) => {
              const attachment = await uploadAttachment.mutateAsync(file);
              return attachment.contentPath;
            }}
            onAttachImage={async (file) => { await uploadAttachment.mutateAsync(file); }}
            liveRunSlot={<LiveRunWidget issueId={issueId!} companyId={issue.companyId} liveRuns={liveRuns} activeRun={activeRun} />}
          />
        </TabsContent>

        <TabsContent value="subissues">
          {allIssuesError ? (
            <p role="alert" className="text-xs text-destructive">{allIssuesError.message}</p>
          ) : !allIssues ? (
            <p aria-live="polite" className="text-xs text-muted-foreground">Loading sub-items…</p>
          ) : childIssues.length === 0 ? (
            <p aria-live="polite" className="text-xs text-muted-foreground">No sub-items.</p>
          ) : (
            <div className="overflow-hidden tactile-card border-border bg-card dark:border-border dark:bg-card divide-y divide-border dark:divide-border">
              {childIssues.map((child) => (
                <Link
                  key={child.id}
                  to={`/issues/${child.identifier ?? child.id}`}
                  state={location.state}
                  className="flex items-center justify-between px-3 py-2 text-sm hover:bg-accent/20 transition-colors"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusIcon status={child.status} />
                    <PriorityIcon priority={child.priority} />
                    <span className="font-mono text-muted-foreground shrink-0 tabular-nums">
                      {child.identifier ?? child.id.slice(0, 8)}
                    </span>
                    <span className="truncate">{child.title}</span>
                  </div>
                  {child.assigneeAgentId && (() => {
                    const name = agentMap.get(child.assigneeAgentId)?.name;
                    return name
                      ? <Identity name={name} size="sm" />
                      : <span className="text-muted-foreground font-mono tabular-nums">{child.assigneeAgentId.slice(0, 8)}</span>;
                  })()}
                </Link>
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="activity">
          <IssueActivityTimeline
            linkedRuns={linkedRuns}
            issueCostSummary={issueCostSummary}
            activity={activity}
            agentMap={agentMap}
            costTitleClassName="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
          />
        </TabsContent>
      </Tabs>

      {workProducts && workProducts.length > 0 && (
        <Collapsible
          id="work-products"
          open={secondaryOpen.workProducts}
          onOpenChange={(open) => setSecondaryOpen((prev) => ({ ...prev, workProducts: open }))}
          className="tactile-card border-border bg-card dark:border-border dark:bg-card"
        >
          <CollapsibleTrigger className="flex w-full items-center justify-between px-3 py-2 text-left">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground tabular-nums">Work Products ({workProducts.length})</span>
            <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", secondaryOpen.workProducts && "rotate-180")} />
          </CollapsibleTrigger>
          <CollapsibleContent><div className="max-h-[min(24rem,40dvh)] overflow-y-auto pr-1 border-t border-border dark:border-border divide-y divide-border dark:divide-border" tabIndex={0} role="region" aria-label="Issue work products">
            {workProducts.map((product) => <div key={product.id} id={`work-product-${product.id}`} className="flex items-start justify-between gap-3 px-3 py-2 text-xs">
              <div><p className="font-medium">{product.title}</p><p className="text-muted-foreground">{product.summary ?? `${product.provider} · ${product.type}`}</p><p className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums">{product.id}</p></div>
              <Button size="sm" variant="outline" onClick={() => void openWorkProductInBrowser(product.id)}>원본 열기</Button>
            </div>)}
          </div></CollapsibleContent>
        </Collapsible>
      )}

      {linkedApprovals && linkedApprovals.length > 0 && (
        <Collapsible
          open={secondaryOpen.approvals}
          onOpenChange={(open) => setSecondaryOpen((prev) => ({ ...prev, approvals: open }))}
          className="tactile-card border-border bg-card dark:border-border dark:bg-card"
        >
          <CollapsibleTrigger className="flex w-full items-center justify-between px-3 py-2 text-left">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground tabular-nums">
              Linked Approvals ({linkedApprovals.length})
            </span>
            <ChevronDown
              className={cn("h-4 w-4 text-muted-foreground transition-transform", secondaryOpen.approvals && "rotate-180")}
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="border-t border-border dark:border-border divide-y divide-border dark:divide-border">
              {linkedApprovals.map((approval) => (
                <Link
                  key={approval.id}
                  to={`/approvals/${approval.id}`}
                  className="flex items-center justify-between px-3 py-2 text-xs hover:bg-accent/20 transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <StatusBadge status={approval.status} />
                    <span className="font-medium">
                      {approval.type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}
                    </span>
                    <span className="font-mono text-muted-foreground tabular-nums">{approval.id.slice(0, 8)}</span>
                  </div>
                  <span className="text-muted-foreground">{relativeTime(approval.createdAt)}</span>
                </Link>
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}


      {/* Mobile properties drawer */}
      <Sheet open={mobilePropsOpen} onOpenChange={setMobilePropsOpen}>
        <SheetContent side="bottom" className="max-h-[85dvh] pb-[env(safe-area-inset-bottom)]">
          <SheetHeader>
            <SheetTitle className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Properties</SheetTitle>
          </SheetHeader>
          <ScrollArea className="flex-1 overflow-y-auto">
            <div className="px-4 pb-4">
              <IssueProperties issue={issue} onUpdate={updateIssueProperties} inline />
            </div>
          </ScrollArea>
        </SheetContent>
      </Sheet>
      <ScrollToBottom />
    </div>
  );
}
