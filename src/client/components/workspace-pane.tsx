import { useCallback, useMemo, useRef, useState } from "react"
import { Columns2, FileDiff, FileText, GitBranch, History, Loader2, RefreshCw, Sparkles } from "lucide-react"
import { Group, Panel, Separator } from "react-resizable-panels"
import type { ArticleSidecarResponse, ReorderDraftResponse, WorkspaceFileResponse } from "@shared/api-contracts"
import type { BlueprintNode, EditProposal, SectionGutterItem } from "@shared/domain-types"
import { BlueprintTree } from "@/components/blueprint-tree"
import type { BlueprintGenerationNode } from "@/components/blueprint-tree"
import { DraftEditor } from "@/components/draft-editor"
import type { DraftJumpTarget } from "@/components/draft-editor"
import { ProposalDiffReview } from "@/components/proposal-diff-review"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip } from "@/components/ui/tooltip"
import type { ReconcileArticleClientOptions } from "@/hooks/use-article"
import type { WriteFileApiOptions } from "@/lib/api"
import { cn } from "@/lib/utils"

export type WorkspaceTab = "blueprint" | "draft" | "split"

export interface WorkspacePaneProps {
  activeTab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  activeFile: WorkspaceFileResponse | null
  isLoadingFile: boolean
  lastSyncedAt: string | null
  article: ArticleSidecarResponse | null
  isLoadingArticle: boolean
  isSavingArticle: boolean
  isReorderingDraft: boolean
  isReconcilingArticle: boolean
  articleError: string | null
  proposals: EditProposal[]
  selectedProposalId: string | null
  diffReviewOpen: boolean
  processingProposalId: string | null
  proposalError: string | null
  isAgentReady: boolean
  isAgentBusy: boolean
  onClearArticleError: () => void
  onUpdateBlueprint: (nodes: BlueprintNode[], thesis?: string) => Promise<ArticleSidecarResponse | null>
  onReorderDraft: (expectedHash?: string) => Promise<ReorderDraftResponse | null>
  onReconcileArticle: (options?: ReconcileArticleClientOptions) => Promise<ArticleSidecarResponse | null>
  onSaveFile: (filePath: string, content: string, options?: WriteFileApiOptions) => Promise<WorkspaceFileResponse>
  onAcceptDiskFile: (file: WorkspaceFileResponse) => void
  onDiffReviewOpenChange: (open: boolean) => void
  onSelectProposal: (proposalId: string) => void
  onAcceptProposal: (proposalId: string) => Promise<void>
  onRejectProposal: (proposalId: string) => Promise<void>
  onReviseProposal: (proposal: EditProposal, targetLabel: string) => void
  onClearProposalError: () => void
  onTargetNodeInChat: (node: BlueprintNode) => void
  onGenerateSection: (node: BlueprintNode, headingLevel: number) => Promise<void>
  onGenerateBranch: (rootNode: BlueprintNode, branchNodes: BlueprintGenerationNode[]) => Promise<void>
  onGenerateAll: (targetNodes: BlueprintGenerationNode[]) => Promise<void>
  onSmoothTransitions: (orderedNodes: BlueprintGenerationNode[]) => Promise<void>
  onReviewProposal: (proposalId: string) => void
  onTargetSelection: (selectionText: string) => void
  isHistoryOpen: boolean
  forceSyncNonce: number
  onToggleHistory: () => void
  onDraftContentReport?: (path: string, content: string) => void
}

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) {
    return 0
  }
  return trimmed.split(/\s+/).length
}

/** Center IDE pane switching smoothly between Blueprint Tree, Split, and Draft Markdown views. */
export function WorkspacePane({
  activeTab,
  onTabChange,
  activeFile,
  isLoadingFile,
  lastSyncedAt,
  article,
  isLoadingArticle,
  isSavingArticle,
  isReorderingDraft,
  isReconcilingArticle,
  articleError,
  proposals,
  selectedProposalId,
  diffReviewOpen,
  processingProposalId,
  proposalError,
  isAgentReady,
  isAgentBusy,
  onClearArticleError,
  onUpdateBlueprint,
  onReorderDraft,
  onReconcileArticle,
  onSaveFile,
  onAcceptDiskFile,
  onDiffReviewOpenChange,
  onSelectProposal,
  onAcceptProposal,
  onRejectProposal,
  onReviseProposal,
  onClearProposalError,
  onTargetNodeInChat,
  onGenerateSection,
  onGenerateBranch,
  onGenerateAll,
  onSmoothTransitions,
  onReviewProposal,
  onTargetSelection,
  isHistoryOpen,
  forceSyncNonce,
  onToggleHistory,
  onDraftContentReport,
}: WorkspacePaneProps) {
  const [draftOverride, setDraftOverride] = useState<{ path: string; content: string } | null>(null)
  const [jumpTarget, setJumpTarget] = useState<DraftJumpTarget | null>(null)
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null)
  const jumpNonceRef = useRef(0)

  const activeFilePath = activeFile?.path ?? null
  const handleDraftContentChange = useCallback(
    (content: string): void => {
      if (!activeFilePath) {
        return
      }
      setDraftOverride({ path: activeFilePath, content })
      onDraftContentReport?.(activeFilePath, content)
    },
    [activeFilePath, onDraftContentReport]
  )

  const handleJumpToDraftSection = useCallback(
    (item: SectionGutterItem): void => {
      jumpNonceRef.current += 1
      setJumpTarget({
        nodeId: item.nodeId,
        title: item.title,
        sectionIndex: item.sectionIndex,
        startLine: item.startLine,
        nonce: jumpNonceRef.current,
      })
      if (activeTab === "blueprint") {
        onTabChange("draft")
      }
    },
    [activeTab, onTabChange]
  )

  const handleJumpToBlueprintNode = useCallback(
    (nodeId: string): void => {
      setFocusedNodeId(nodeId)
      if (activeTab === "draft") {
        onTabChange("blueprint")
      }
    },
    [activeTab, onTabChange]
  )

  const effectiveContent = activeFile
    ? draftOverride?.path === activeFile.path
      ? draftOverride.content
      : activeFile.content
    : ""
  const wordCount = useMemo(() => (activeFile ? countWords(effectiveContent) : 0), [activeFile, effectiveContent])
  const pendingProposals = useMemo(() => proposals.filter(item => item.status === "pending"), [proposals])

  const renderBlueprintContent = () => {
    if (!activeFile) {
      return (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-8 py-12">
            <div className="flex items-center gap-2">
              <Badge variant="warm">Blueprint View</Badge>
              <span className="font-mono text-[11px] text-muted-foreground">1:1 Markdown section tree</span>
            </div>
            <h1 className="font-serif text-3xl font-medium tracking-tight text-foreground">
              Structure the argument before expanding prose
            </h1>
            <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
              Select a Markdown article from the Explorer to inspect or edit its Blueprint Tree. Outlines persist lazily
              under{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                .loreloom/articles/
              </code>{" "}
              while keeping your <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">.md</code> files
              completely clean.
            </p>
          </div>
        </div>
      )
    }

    if (isLoadingArticle || !article) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>Reconciling Blueprint Tree...</span>
        </div>
      )
    }

    return (
      <BlueprintTree
        article={article}
        activeFileHash={activeFile.hash}
        isSaving={isSavingArticle}
        isReordering={isReorderingDraft}
        isReconciling={isReconcilingArticle}
        error={articleError}
        focusedNodeId={focusedNodeId}
        pendingProposals={pendingProposals}
        isAgentReady={isAgentReady}
        isAgentBusy={isAgentBusy}
        onClearError={onClearArticleError}
        onUpdateBlueprint={onUpdateBlueprint}
        onReorderDraft={onReorderDraft}
        onReconcileArticle={onReconcileArticle}
        onDraftReordered={onAcceptDiskFile}
        onJumpToDraftSection={handleJumpToDraftSection}
        onTargetNodeInChat={onTargetNodeInChat}
        onGenerateSection={onGenerateSection}
        onGenerateBranch={onGenerateBranch}
        onGenerateAll={onGenerateAll}
        onSmoothTransitions={onSmoothTransitions}
        onReviewProposal={onReviewProposal}
      />
    )
  }

  const renderDraftContent = () => {
    if (isLoadingFile) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>Loading Markdown file...</span>
        </div>
      )
    }

    if (!activeFile) {
      return (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[68ch] flex-col gap-5 px-8 py-12">
            <div className="flex items-center gap-2">
              <Badge variant="muted">Draft View</Badge>
              <span className="font-mono text-[11px] text-muted-foreground">Select a Markdown file to edit</span>
            </div>

            <h1 className="font-serif text-4xl font-medium leading-tight tracking-tight text-foreground">
              Clean Markdown prose, with surgical AI diff review
            </h1>

            <p className="font-serif text-lg leading-relaxed text-muted-foreground">
              Select an article from the Explorer once a workspace is open. Loreloom keeps your{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">.md</code> files
              readable in any editor while linking headings directly to your Blueprint Tree.
            </p>

            <div className="mt-2 rounded-md border border-border bg-surface/65 p-4 text-xs text-muted-foreground">
              <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
                <Sparkles className="size-3.5 text-accent-warm" />
                <span>Zero silent overwrites</span>
              </div>
              Every rewrite proposed from a blueprint node or highlighted passage opens as an explicit accept/reject
              diff before touching disk, with automatic snapshots in{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                .loreloom/history.git
              </code>
              .
            </div>
          </div>
        </div>
      )
    }

    return (
      <DraftEditor
        file={activeFile}
        sectionGutter={article?.sectionGutter ?? []}
        jumpTarget={jumpTarget}
        defaultGutterOpen={activeTab !== "split"}
        forceSyncNonce={forceSyncNonce}
        onJumpToBlueprintNode={handleJumpToBlueprintNode}
        onTargetSelection={onTargetSelection}
        onSaveFile={onSaveFile}
        onAcceptDiskFile={onAcceptDiskFile}
        onDraftContentChange={handleDraftContentChange}
      />
    )
  }

  return (
    <main className="flex h-full min-w-0 flex-col bg-background text-foreground">
      <Tabs
        value={activeTab}
        onValueChange={value => {
          if (value === "blueprint" || value === "draft" || value === "split") {
            onTabChange(value)
          }
        }}
        className="flex h-full min-h-0 flex-col"
      >
        <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border bg-panel/60 px-3">
          <div className="flex min-w-0 items-center gap-3">
            <TabsList aria-label="Workspace view">
              <TabsTrigger value="blueprint">
                <GitBranch className="size-3.5" />
                <span>Blueprint</span>
              </TabsTrigger>
              <TabsTrigger value="split">
                <Columns2 className="size-3.5" />
                <span>Split</span>
              </TabsTrigger>
              <TabsTrigger value="draft">
                <FileText className="size-3.5" />
                <span>Draft</span>
              </TabsTrigger>
            </TabsList>

            <span
              title={activeFile?.path ?? undefined}
              className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline"
            >
              {activeFile ? activeFile.path : "No active article"}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {activeFile && pendingProposals.length > 0 ? (
              <Tooltip
                content={diffReviewOpen ? "Collapse Pending Diff Review" : "Open Pending Diff Review"}
                side="bottom"
              >
                <Button
                  variant="accent"
                  size="xs"
                  aria-pressed={diffReviewOpen}
                  onClick={() => onDiffReviewOpenChange(!diffReviewOpen)}
                  className="h-6 gap-1 px-2 font-mono text-[10px]"
                >
                  <FileDiff className="size-3" />
                  <span>
                    {pendingProposals.length} pending {pendingProposals.length === 1 ? "diff" : "diffs"}
                  </span>
                </Button>
              </Tooltip>
            ) : null}

            {activeFile && article && !article.orderMatchesDraft ? (
              <Badge variant="warm" className="hidden font-mono text-[10px] md:inline-flex">
                Order out of sync
              </Badge>
            ) : null}

            {activeFile && lastSyncedAt ? (
              <span className="hidden items-center gap-1 font-mono text-[10px] text-status-ok md:inline-flex">
                <RefreshCw className="size-2.5" />
                <span>Synced</span>
              </span>
            ) : null}

            {activeFile ? (
              <>
                <Badge variant="muted" className="font-mono text-[10px]">
                  {wordCount} {wordCount === 1 ? "word" : "words"}
                </Badge>
                <Tooltip content="Article History (⌘H)">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label="Toggle Article History"
                    aria-pressed={isHistoryOpen}
                    onClick={onToggleHistory}
                    className={cn("h-7 gap-1.5 px-2 text-xs", isHistoryOpen && "bg-surface-hover text-foreground")}
                  >
                    <History className="size-3.5 text-accent-warm" />
                    <span className="hidden sm:inline">History</span>
                  </Button>
                </Tooltip>
              </>
            ) : (
              <Badge variant="muted" className="font-mono text-[10px]">
                Workspace
              </Badge>
            )}
          </div>
        </div>

        {/* Pending AI Edit Proposal Diff Review Banner/Panel */}
        {activeFile && pendingProposals.length > 0 ? (
          <ProposalDiffReview
            proposals={pendingProposals}
            article={article}
            selectedProposalId={selectedProposalId}
            expanded={diffReviewOpen}
            processingProposalId={processingProposalId}
            error={proposalError}
            onExpandedChange={onDiffReviewOpenChange}
            onSelectProposal={onSelectProposal}
            onAcceptProposal={onAcceptProposal}
            onRejectProposal={onRejectProposal}
            onReviseProposal={onReviseProposal}
            onClearError={onClearProposalError}
          />
        ) : null}

        {/* Center Content Surface: Blueprint, Draft, or Resizable Split */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {activeTab === "blueprint" ? (
            renderBlueprintContent()
          ) : activeTab === "draft" ? (
            renderDraftContent()
          ) : (
            <Group id="loreloom-center-split" orientation="horizontal" className="h-full min-h-0 w-full">
              <Panel id="split-blueprint" defaultSize="44%" minSize="28%">
                <div className="flex h-full min-h-0 flex-col overflow-hidden">{renderBlueprintContent()}</div>
              </Panel>
              <Separator className="ide-resize-handle" aria-label="Resize Blueprint and Draft split" />
              <Panel id="split-draft" defaultSize="56%" minSize="32%">
                <div className="flex h-full min-h-0 flex-col overflow-hidden">{renderDraftContent()}</div>
              </Panel>
            </Group>
          )}
        </div>
      </Tabs>
    </main>
  )
}
