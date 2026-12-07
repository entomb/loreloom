import { useState } from "react"
import { AlertTriangle, Plus, RefreshCw, Search, X } from "lucide-react"
import type {
  ArticleSidecarResponse,
  DeleteSectionResponse,
  ReorderDraftResponse,
  WorkspaceFileResponse,
} from "@shared/api-contracts"
import type { BlueprintNode, ChatTarget, EditProposal, SectionGutterItem } from "@shared/domain-types"
import { AutoGrowTextarea, BlueprintCard } from "@/components/blueprint/blueprint-card"
import { BlueprintToolbar } from "@/components/blueprint/blueprint-toolbar"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { BlueprintArticleCommandId } from "@/context/article-session-context"
import type { UpdateBlueprintOptions } from "@/hooks/use-article"
import { useBlueprintController } from "@/hooks/use-blueprint-controller"
import type { BlueprintJumpTarget } from "@/hooks/use-blueprint-controller"
import { MAX_BLUEPRINT_DEPTH, getBlueprintSubtreeHeight, isBlueprintDescendant } from "@/lib/blueprint-dnd"
import type { BlueprintGenerationNode } from "@/lib/blueprint-prompts"
import { cn } from "@/lib/utils"

export interface BlueprintTreeProps {
  article: ArticleSidecarResponse
  workspacePath?: string | null
  activeFileHash: string
  isSaving: boolean
  isReordering: boolean
  isReconciling?: boolean
  error: string | null
  /** Card clicked or focused inside the Blueprint; only drives the subtle focus cue. */
  focusedNodeId?: string | null
  /** Explicit Draft → Blueprint jump; centers the card and flashes its transient ring. */
  jumpTarget?: BlueprintJumpTarget | null
  /** Passively scrolls the active card into view during Split cursor sync without stealing focus. */
  passiveScrollNodeId?: string | null
  activeChatTarget?: ChatTarget
  pendingProposals?: EditProposal[]
  isAgentReady?: boolean
  isAgentBusy?: boolean
  /** Reports the focused card so the Draft can highlight and scroll to its section passively. */
  onFocusNode?: (nodeId: string) => void
  /** Keeps the per-card "Open in Draft" footer link; hide it while the Draft is visible side by side. */
  showOpenInDraftAction?: boolean
  onClearError: () => void
  onUpdateBlueprint: (
    nodes: BlueprintNode[],
    thesis?: string,
    options?: UpdateBlueprintOptions
  ) => Promise<ArticleSidecarResponse | null>
  onReorderDraft: (expectedHash?: string) => Promise<ReorderDraftResponse | null>
  onDeleteSection?: (nodeId: string, expectedRevision?: string) => Promise<DeleteSectionResponse | null>
  onReconcileArticle: (options?: { adoptDraftOrder?: boolean }) => Promise<ArticleSidecarResponse | null>
  onDraftReordered?: (file: WorkspaceFileResponse) => void
  onJumpToDraftSection: (item: SectionGutterItem) => void
  onTargetNodeInChat?: (node: BlueprintNode) => void
  onToggleChatTargetNode?: (node: BlueprintNode) => void
  onResetChatTarget?: () => void
  onGenerateSection?: (node: BlueprintNode, headingLevel: number) => Promise<void>
  onGenerateBranch?: (rootNode: BlueprintNode, branchNodes: BlueprintGenerationNode[]) => Promise<void>
  onGenerateAll?: (targetNodes: BlueprintGenerationNode[]) => Promise<void>
  onSmoothTransitions?: (orderedNodes: BlueprintGenerationNode[]) => Promise<void>
  onRunArticleCommand?: (commandId: BlueprintArticleCommandId) => Promise<void>
  onReviewProposal?: (proposalId: string) => void
}

function countBlueprintDescendants(
  nodeId: string,
  childrenById: ReadonlyMap<string | null, readonly string[]>
): number {
  const children = childrenById.get(nodeId)
  if (!children || children.length === 0) {
    return 0
  }
  let count = 0
  for (const childId of children) {
    count += 1 + countBlueprintDescendants(childId, childrenById)
  }
  return count
}

/**
 * Interactive Blueprint Tree orchestrating `useBlueprintController`, `BlueprintToolbar`,
 * memoized `BlueprintCard` rows, conflict/error banners, and root unnest drop zone.
 */
export function BlueprintTree({
  article,
  workspacePath = null,
  activeFileHash,
  isSaving,
  error,
  focusedNodeId = null,
  jumpTarget = null,
  passiveScrollNodeId = null,
  activeChatTarget,
  pendingProposals = [],
  isAgentReady = false,
  isAgentBusy = false,
  onFocusNode,
  showOpenInDraftAction = false,
  onClearError,
  onUpdateBlueprint,
  onReorderDraft,
  onDeleteSection,
  onReconcileArticle,
  onDraftReordered,
  onJumpToDraftSection,
  onTargetNodeInChat,
  onToggleChatTargetNode,
  onResetChatTarget,
  onGenerateSection,
  onGenerateBranch,
  onGenerateAll,
  onSmoothTransitions,
  onRunArticleCommand,
  onReviewProposal,
}: BlueprintTreeProps) {
  const controller = useBlueprintController({
    article,
    workspacePath,
    activeFileHash,
    jumpTarget,
    passiveScrollNodeId,
    pendingProposals,
    onClearError,
    onUpdateBlueprint,
    onReorderDraft,
    onDeleteSection,
    onReconcileArticle,
    onDraftReordered,
    onGenerateSection,
    onGenerateBranch,
    onGenerateAll,
    onSmoothTransitions,
  })

  const {
    retryPersist,
    flushTextPersist,
    registerCardRef,
    registerTitleInputRef,
    togglePromptCollapsed,
    toggleProsePreview,
    resetDragState,
  } = controller

  const [searchOpen, setSearchOpen] = useState(false)
  const canRunAgentActions = isAgentReady && !isAgentBusy
  const agentDisabledReason = !isAgentReady ? "Connect OpenCode in Chat first" : "Wait for the current reply to finish"
  const activeTargetNodeId =
    activeChatTarget?.kind === "node" || activeChatTarget?.kind === "branch" ? activeChatTarget.nodeId : null
  const hasSearchQuery = controller.searchQuery.trim().length > 0

  const handleToggleSearch = (): void => {
    setSearchOpen(open => {
      if (open && controller.searchQuery) {
        controller.handleSearchQueryChange("")
      }
      return !open
    })
  }

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <BlueprintToolbar
        totalNodeCount={controller.localNodes.length}
        visibleItemCount={controller.visibleItems.length}
        generatableCount={controller.generatableCount}
        linkedSectionCount={controller.linkedSectionCount}
        isAgentBusy={isAgentBusy}
        canRunAgentActions={canRunAgentActions}
        agentDisabledReason={agentDisabledReason}
        saveFailed={controller.lastSaveFailed}
        revisionConflict={controller.revisionConflict}
        isFiltered={controller.isFiltered}
        statusFilter={controller.statusFilter}
        isSearchOpen={searchOpen}
        hasSearchQuery={hasSearchQuery}
        filterPills={controller.filterPills}
        activeFilterMeta={controller.activeFilterMeta}
        hasGenerateAllAction={Boolean(onGenerateAll)}
        hasSmoothTransitionsAction={Boolean(onSmoothTransitions)}
        hasArticleCommandAction={Boolean(onRunArticleCommand)}
        onGenerateAll={() => void controller.handleTriggerGenerateAll()}
        onSmoothTransitions={() => void controller.handleTriggerSmoothTransitions()}
        onRunArticleCommand={onRunArticleCommand ? commandId => void onRunArticleCommand(commandId) : undefined}
        onAddRootSection={() => controller.handleAddSection(null)}
        onSelectStatusFilter={controller.handleSelectStatusFilter}
        onToggleSearch={handleToggleSearch}
        onExpandAll={() => controller.tree.expandAll()}
        onCollapseAll={() => controller.tree.collapseAll()}
      />

      {/* Inline Blueprint Section Search Strip */}
      {searchOpen ? (
        <div
          role="search"
          aria-label="Filter blueprint sections"
          className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface/95 px-3 py-1.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded border border-border bg-background px-2 py-0.5 focus-within:border-accent-warm/70">
            <Search className="size-3 shrink-0 text-muted-foreground" />
            <input
              type="text"
              autoFocus
              value={controller.searchQuery}
              onChange={event => controller.handleSearchQueryChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  event.preventDefault()
                  controller.handleSearchQueryChange("")
                  setSearchOpen(false)
                }
              }}
              placeholder="Search titles, notes, or prose..."
              aria-label="Search blueprint sections input"
              className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-foreground-subtle/50 focus:outline-none"
            />
            {hasSearchQuery ? (
              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                {controller.visibleItems.length}/{controller.localNodes.length}
              </span>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close blueprint search"
            onClick={() => {
              controller.handleSearchQueryChange("")
              setSearchOpen(false)
            }}
            className="size-6"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      ) : null}

      {/* Concurrent Blueprint Revision Conflict Banner */}
      {controller.revisionConflict ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-accent-warm-soft px-4 py-2 text-sm text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-status-warn" />
            <span className="leading-snug">{controller.revisionConflict}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="secondary" size="xs" onClick={controller.handleReloadLatestBlueprint}>
              <RefreshCw className="size-3" />
              <span>Reload latest</span>
            </Button>
            <Button
              variant="accent"
              size="xs"
              disabled={isSaving}
              onClick={controller.handleOverwriteBlueprintConflict}
            >
              <span>Keep my edits</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Error Banner */}
      {error && !controller.revisionConflict ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-sm text-destructive"
        >
          <span className="truncate">{error}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            {controller.lastSaveFailed || controller.hasUnsavedText ? (
              <Button variant="outline" size="xs" disabled={isSaving} onClick={retryPersist}>
                Retry
              </Button>
            ) : null}
            <button
              type="button"
              aria-label="Dismiss blueprint error"
              onClick={onClearError}
              className="rounded p-0.5 hover:bg-destructive/15"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Scrollable Blueprint Canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-3 py-3.5 @[480px]:gap-4 @[480px]:px-5 @[480px]:py-5">
          {/* Article Title & Thesis Card */}
          <div className="elevation-card rounded-md border border-border/55 bg-surface px-3.5 py-3 transition-colors focus-within:border-border-strong">
            <div className="mb-2 flex items-center justify-between gap-2">
              <label
                htmlFor="blueprint-thesis-input"
                className="font-mono text-xs font-semibold uppercase tracking-[0.08em] text-foreground-subtle/75"
              >
                Thesis
              </label>
              {article.articleTitle ? (
                <span className="truncate font-serif text-sm text-muted-foreground" title={article.articleTitle}>
                  # {article.articleTitle}
                </span>
              ) : null}
            </div>
            <AutoGrowTextarea
              id="blueprint-thesis-input"
              minRows={2}
              value={controller.localThesis}
              onChange={event => controller.handleThesisChange(event.target.value)}
              onBlur={flushTextPersist}
              placeholder="Main idea, audience, or angle..."
              className="min-h-[2.25rem] text-sm leading-relaxed text-foreground placeholder:text-foreground-subtle/50"
            />
          </div>

          {/* Headless Tree Container */}
          <div
            {...controller.tree.getContainerProps("Blueprint sections")}
            className="relative flex flex-col gap-2.5 pb-6 focus:outline-none"
          >
            {controller.localNodes.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/75 bg-surface/40 px-6 py-10 text-center">
                <p className="text-sm font-medium text-foreground-muted">No sections yet</p>
                <p className="mx-auto mt-1 max-w-sm text-sm leading-relaxed text-foreground-subtle/65">
                  Add a section below, or write{" "}
                  <code className="rounded bg-muted/70 px-1 py-0.5 font-mono text-xs text-foreground-muted">##</code>{" "}
                  headings in Draft.
                </p>
                <div className="mt-4 flex items-center justify-center gap-2">
                  <Button variant="default" size="sm" onClick={() => controller.handleAddSection(null)}>
                    <Plus className="size-3.5" />
                    <span>Add section</span>
                  </Button>
                </div>
              </div>
            ) : controller.visibleItems.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/75 bg-surface/40 px-6 py-8 text-center">
                <p className="text-sm font-medium text-foreground-muted">
                  {hasSearchQuery ? "No matching sections" : `No ${controller.statusFilter} sections`}
                </p>
                <p className="mt-1 text-xs text-foreground-subtle/65">
                  Clear{" "}
                  {hasSearchQuery && controller.statusFilter !== "all"
                    ? "search and filter"
                    : hasSearchQuery
                      ? "search"
                      : "the filter"}{" "}
                  to show all {controller.localNodes.length}{" "}
                  {controller.localNodes.length === 1 ? "section" : "sections"}.
                </p>
                <div className="mt-3 flex items-center justify-center">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      controller.handleSelectStatusFilter("all")
                      controller.handleSearchQueryChange("")
                    }}
                  >
                    <X className="size-3" />
                    <span>Clear filter</span>
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {controller.visibleItems.map(item => {
                  const record = item.getItemData()
                  const node = record.node
                  if (!node) {
                    return null
                  }

                  const level = item.getItemMeta().level
                  const headingLevel = node.headingLevel ?? Math.min(6, level + 2)
                  const hasChildren = record.childrenIds.length > 0
                  const isExpanded = item.isExpanded()
                  const collapsedDescendantCount =
                    hasChildren && !isExpanded && !controller.isFiltered
                      ? countBlueprintDescendants(node.id, controller.childrenById)
                      : 0
                  const parsedSection = controller.sectionByNodeId.get(node.id) ?? null
                  const sectionBody = parsedSection?.body.trim() ?? ""
                  const isBeingDragged =
                    controller.draggingNodeId !== null &&
                    (controller.draggingNodeId === node.id ||
                      isBlueprintDescendant(node.id, controller.draggingNodeId, controller.nodeById))
                  const dropPosition =
                    !controller.isFiltered && controller.dropIntent?.targetNodeId === node.id
                      ? controller.dropIntent.position
                      : null

                  return (
                    <BlueprintCard
                      key={item.getKey()}
                      item={item}
                      node={node}
                      parentNode={node.parentId ? (controller.nodeById.get(node.parentId) ?? null) : null}
                      level={level}
                      headingLevel={headingLevel}
                      hasChildren={hasChildren}
                      collapsedDescendantCount={collapsedDescendantCount}
                      isExpanded={isExpanded}
                      isFiltered={controller.isFiltered}
                      isPromptCollapsed={controller.collapsedPrompts.has(node.id)}
                      isProsePreviewOpen={controller.expandedProsePreviews.has(node.id)}
                      gutterItem={controller.gutterByNodeId.get(node.id) ?? null}
                      sectionBody={sectionBody}
                      pendingProposal={controller.pendingProposalByNodeId.get(node.id) ?? null}
                      isActiveChatTarget={activeTargetNodeId === node.id}
                      isFocused={focusedNodeId === node.id}
                      isTransientJump={Boolean(
                        jumpTarget && jumpTarget.nodeId === node.id && controller.clearedJumpNonce !== jumpTarget.nonce
                      )}
                      isBeingDragged={isBeingDragged}
                      isDropBefore={dropPosition === "before"}
                      isDropAfter={dropPosition === "after"}
                      isDropInside={dropPosition === "inside"}
                      canAddChild={level < MAX_BLUEPRINT_DEPTH && headingLevel !== 0}
                      canOutdent={!controller.isFiltered && node.parentId !== null}
                      canIndent={
                        !controller.isFiltered &&
                        item.getItemMeta().posInSet > 0 &&
                        level + getBlueprintSubtreeHeight(node.id, controller.childrenById) < MAX_BLUEPRINT_DEPTH
                      }
                      canRunAgentActions={canRunAgentActions}
                      agentDisabledReason={agentDisabledReason}
                      connector={controller.connectorById.get(node.id)}
                      hasGenerateSectionAction={Boolean(onGenerateSection)}
                      hasGenerateBranchAction={Boolean(onGenerateBranch)}
                      hasTargetInChatAction={Boolean(onTargetNodeInChat)}
                      onFocusNode={onFocusNode}
                      showOpenInDraftAction={showOpenInDraftAction}
                      onRegisterCardRef={registerCardRef}
                      onRegisterTitleInputRef={registerTitleInputRef}
                      onTitleChange={controller.handleTitleChange}
                      onPromptChange={controller.handlePromptChange}
                      onHeadingLevelChange={controller.handleHeadingLevelChange}
                      onBlurText={flushTextPersist}
                      onAddChildSection={controller.handleAddSection}
                      onDeleteNode={controller.handleDeleteNode}
                      onKeepUnlinkedForRegen={controller.handleKeepUnlinkedForRegen}
                      onIndentNode={controller.handleIndentNode}
                      onOutdentNode={controller.handleOutdentNode}
                      onTogglePromptCollapsed={togglePromptCollapsed}
                      onToggleCollapseSection={controller.handleToggleCollapseSection}
                      onToggleProsePreview={toggleProsePreview}
                      onJumpToDraftSection={onJumpToDraftSection}
                      onTargetNodeInChat={onTargetNodeInChat}
                      onToggleChatTargetNode={onToggleChatTargetNode}
                      onResetChatTarget={onResetChatTarget}
                      onGenerateSection={controller.handleTriggerGenerateSection}
                      onGenerateBranch={controller.handleTriggerGenerateBranch}
                      onReviewProposal={onReviewProposal}
                      onDragStart={controller.handleCardDragStart}
                      onDragEnd={resetDragState}
                      onDragOver={controller.handleCardDragOver}
                      onDragLeave={controller.handleCardDragLeave}
                      onDrop={controller.handleCardDrop}
                    />
                  )
                })}

                {controller.showRootUnnestZone ? (
                  <div
                    onDragOver={controller.handleRootDragOver}
                    onDragLeave={() => controller.setIsRootDropOver(false)}
                    onDrop={event => void controller.handleRootDrop(event)}
                    className={cn(
                      "flex min-h-9 items-center justify-center rounded-md border border-dashed px-3 text-xs transition-colors",
                      controller.isRootDropOver
                        ? "border-accent-warm bg-accent-warm-soft/65 font-medium text-accent-warm"
                        : "border-border/70 bg-panel/30 text-foreground-subtle/70"
                    )}
                  >
                    Drop here to make top-level (H2)
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Confirmation dialog when deleting a Blueprint section that has non-empty Draft prose */}
      <Dialog
        open={controller.pendingDeleteSection !== null}
        onOpenChange={open => {
          if (!open) {
            controller.handleCancelDeleteNode()
          }
        }}
      >
        <DialogContent className="max-w-sm p-0" aria-label="Confirm delete section">
          <div className="px-5 pt-5 pb-4">
            <DialogTitle className="text-base font-semibold text-foreground">Delete section?</DialogTitle>
            <DialogDescription className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              Deleting <strong className="font-medium text-foreground">{controller.pendingDeleteSection?.title}</strong>
              {controller.pendingDeleteSection && controller.pendingDeleteSection.descendantCount > 0
                ? ` and its ${controller.pendingDeleteSection.descendantCount} nested ${
                    controller.pendingDeleteSection.descendantCount === 1 ? "section" : "sections"
                  }`
                : ""}{" "}
              will remove both the Blueprint section and its Draft prose. A snapshot is saved in History.
            </DialogDescription>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border bg-panel/50 px-5 py-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={controller.isDeletingSection}
              onClick={controller.handleCancelDeleteNode}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={controller.isDeletingSection}
              onClick={() => void controller.handleConfirmDeleteNode()}
              className="bg-destructive text-destructive-foreground hover:opacity-90"
            >
              {controller.isDeletingSection ? "Deleting..." : "Delete section"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
