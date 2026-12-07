import { memo, useLayoutEffect, useRef } from "react"
import type { DragEvent, TextareaHTMLAttributes } from "react"
import type { ItemInstance } from "@headless-tree/core"
import {
  AlertTriangle,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Eye,
  EyeOff,
  FileDiff,
  GripVertical,
  Layers,
  MessageSquareText,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react"
import type {
  BlueprintNode,
  EditProposal,
  NodeStatus,
  SectionGutterItem,
  SectionHeadingLevel,
} from "@shared/domain-types"
import { formatSectionHeadingLabel } from "@shared/domain-types"
import { SafeMarkdown } from "@/components/chat/safe-markdown"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import type { BlueprintTreeConnectorGeometry, BlueprintTreeNodeRecord } from "@/hooks/use-blueprint-controller"
import { BLUEPRINT_TREE_INDENT_PX, BLUEPRINT_TREE_RAIL_OFFSET_PX } from "@/hooks/use-blueprint-controller"
import { cn } from "@/lib/utils"

const STATUS_STYLE: Record<NodeStatus, { label: string; className: string; title: string }> = {
  synced: {
    label: "synced",
    className: "border-status-ok/35 bg-status-ok/10 text-status-ok",
    title: "Matches Markdown section",
  },
  draft: {
    label: "draft",
    className: "border-border/70 bg-background/70 text-foreground",
    title: "Draft in progress",
  },
  empty: {
    label: "empty",
    className: "border-border/60 bg-muted/70 text-muted-foreground",
    title: "No prose yet",
  },
  stale: {
    label: "stale",
    className: "border-status-warn/40 bg-status-warn/10 text-status-warn",
    title: "Notes changed since last sync",
  },
  unlinked: {
    label: "unlinked",
    className: "border-destructive/40 bg-destructive/10 text-destructive",
    title: "Heading missing from file",
  },
}

function supportsFieldSizingContent(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content")
}

export interface AutoGrowTextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "rows"> {
  value: string
  minRows?: number
}

/**
 * Flush auto-growing textarea using CSS `field-sizing: content` with a lightweight value-triggered
 * fallback when unsupported, avoiding per-card `ResizeObserver` thrash.
 */
export function AutoGrowTextarea({ value, minRows = 1, className, ...props }: AutoGrowTextareaProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const nativeFieldSizing = supportsFieldSizingContent()

  useLayoutEffect(() => {
    if (nativeFieldSizing) {
      return
    }
    const el = textareaRef.current
    if (!el) {
      return
    }
    if (el.value !== value) {
      el.value = value
    }
    el.style.height = "auto"
    el.style.height = `${el.scrollHeight}px`
  }, [nativeFieldSizing, value])

  return (
    <textarea
      ref={textareaRef}
      rows={minRows}
      value={value}
      className={cn(
        "block w-full resize-none overflow-hidden border-0 bg-transparent p-0 shadow-none [field-sizing:content] focus:ring-0 focus:outline-none",
        className
      )}
      {...props}
    />
  )
}

export interface BlueprintCardProps {
  item: ItemInstance<BlueprintTreeNodeRecord>
  node: BlueprintNode
  parentNode: BlueprintNode | null
  level: number
  headingLevel: number
  hasChildren: boolean
  /** Number of nested descendants currently hidden under this collapsed group card. */
  collapsedDescendantCount?: number
  isExpanded: boolean
  isFiltered: boolean
  isPromptCollapsed: boolean
  isProsePreviewOpen: boolean
  gutterItem: SectionGutterItem | null
  sectionBody: string
  pendingProposal: EditProposal | null
  isActiveChatTarget: boolean
  /** Passively focused (clicked, or focused input inside); only drives the subtle border cue. */
  isFocused: boolean
  isTransientJump: boolean
  isBeingDragged: boolean
  isDropBefore: boolean
  isDropAfter: boolean
  isDropInside: boolean
  canAddChild: boolean
  canOutdent: boolean
  canIndent: boolean
  canRunAgentActions: boolean
  agentDisabledReason: string
  connector?: BlueprintTreeConnectorGeometry
  hasGenerateSectionAction: boolean
  hasGenerateBranchAction: boolean
  hasTargetInChatAction?: boolean
  /** Reports this card as focused so the Draft can highlight and scroll to its section passively. */
  onFocusNode?: (nodeId: string) => void
  /** Keeps the footer "Open in Draft" link; hide it while the Draft is already visible side by side. */
  showOpenInDraftAction?: boolean
  onRegisterCardRef: (nodeId: string, el: HTMLDivElement | null) => void
  onRegisterTitleInputRef: (nodeId: string, el: HTMLInputElement | null) => void
  onTitleChange: (nodeId: string, nextTitle: string) => void
  onPromptChange: (nodeId: string, nextPrompt: string) => void
  onHeadingLevelChange?: (nodeId: string, headingLevel: SectionHeadingLevel) => void
  onBlurText: () => void
  onAddChildSection: (parentId: string) => void
  onDeleteNode: (nodeId: string) => void
  onKeepUnlinkedForRegen: (nodeId: string) => void
  onIndentNode: (nodeId: string) => void
  onOutdentNode: (nodeId: string) => void
  onTogglePromptCollapsed: (nodeId: string) => void
  onToggleCollapseSection: (nodeId: string, item: ItemInstance<BlueprintTreeNodeRecord>, hasChildren: boolean) => void
  onToggleProsePreview: (nodeId: string) => void
  onJumpToDraftSection: (item: SectionGutterItem) => void
  onTargetNodeInChat?: (node: BlueprintNode) => void
  onToggleChatTargetNode?: (node: BlueprintNode) => void
  onResetChatTarget?: () => void
  onGenerateSection: (nodeId: string, headingLevel: number) => void | Promise<void>
  onGenerateBranch: (rootId: string) => void | Promise<void>
  onReviewProposal?: (proposalId: string) => void
  onDragStart: (event: DragEvent<HTMLButtonElement>, node: BlueprintNode, headingLevel: number) => void
  onDragEnd: () => void
  onDragOver: (event: DragEvent<HTMLDivElement>, targetNodeId: string) => void
  onDragLeave: (event: DragEvent<HTMLDivElement>, nodeId: string) => void
  onDrop: (
    event: DragEvent<HTMLDivElement>,
    targetNodeId: string,
    item: ItemInstance<BlueprintTreeNodeRecord>
  ) => void | Promise<void>
}

function BlueprintCardInner({
  item,
  node,
  parentNode,
  level,
  headingLevel,
  hasChildren,
  collapsedDescendantCount = 0,
  isExpanded,
  isFiltered,
  isPromptCollapsed,
  isProsePreviewOpen,
  gutterItem,
  sectionBody,
  pendingProposal,
  isActiveChatTarget,
  isFocused,
  isTransientJump,
  isBeingDragged,
  isDropBefore,
  isDropAfter,
  isDropInside,
  canAddChild,
  canOutdent,
  canIndent,
  canRunAgentActions,
  agentDisabledReason,
  connector,
  hasGenerateSectionAction,
  hasGenerateBranchAction,
  onFocusNode,
  showOpenInDraftAction = false,
  onRegisterCardRef,
  onRegisterTitleInputRef,
  onTitleChange,
  onPromptChange,
  onHeadingLevelChange,
  onBlurText,
  onAddChildSection,
  onDeleteNode,
  onKeepUnlinkedForRegen,
  onIndentNode,
  onOutdentNode,
  onTogglePromptCollapsed,
  onToggleCollapseSection,
  onToggleProsePreview,
  onJumpToDraftSection,
  onTargetNodeInChat,
  onToggleChatTargetNode,
  onResetChatTarget,
  onGenerateSection,
  onGenerateBranch,
  onReviewProposal,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: BlueprintCardProps) {
  const statusMeta = STATUS_STYLE[node.status]
  const hasDraftedProse = sectionBody.length > 0
  const hasPendingDiff = Boolean(pendingProposal)
  const showDiffBadge = Boolean(pendingProposal && onReviewProposal)
  const showStatusBadge = !showDiffBadge && node.status !== "synced"
  const isLinkedToDraft = gutterItem?.startLine !== null && gutterItem?.startLine !== undefined
  const showGoToSection = Boolean(showOpenInDraftAction && isLinkedToDraft && gutterItem)
  const showFooter = showDiffBadge || showStatusBadge || hasDraftedProse || showGoToSection
  const showCollapsedStack = hasChildren && !isExpanded && !isFiltered && collapsedDescendantCount > 0
  const stackLayers = showCollapsedStack ? Math.min(collapsedDescendantCount, 3) : 0
  const itemProps = item.getProps()

  return (
    <div
      {...itemProps}
      ref={el => {
        itemProps.ref?.(el)
        onRegisterCardRef(node.id, el)
      }}
      onClick={event => {
        itemProps.onClick?.(event)
        // Clicking or focusing a card only focuses its Draft section. Chat targeting stays explicit
        // via the target dot so editing a card never changes the AI chat scope.
        onFocusNode?.(node.id)
      }}
      onFocusCapture={() => onFocusNode?.(node.id)}
      onDragOver={event => onDragOver(event, node.id)}
      onDragLeave={event => onDragLeave(event, node.id)}
      onDrop={event => onDrop(event, node.id, item)}
      style={{ marginLeft: isFiltered ? "0px" : `${level * BLUEPRINT_TREE_INDENT_PX}px` }}
      className={cn(
        "group relative rounded-md border bg-surface transition-[border-color,background-color,box-shadow,transform,opacity] duration-150 outline-none focus-visible:ring-1 focus-visible:ring-ring/60",
        stackLayers === 1 && "mb-3",
        stackLayers === 2 && "mb-5",
        stackLayers >= 3 && "mb-7",
        isDropInside
          ? "border-accent-warm bg-accent-warm-soft/55 ring-2 ring-accent-warm/50 shadow-sm"
          : isActiveChatTarget
            ? "elevation-active border-accent-warm bg-accent-warm/[0.06] ring-1 ring-accent-warm/35"
            : hasPendingDiff
              ? "elevation-card border-status-warn/55 bg-status-warn/[0.03] ring-1 ring-status-warn/20"
              : "elevation-card border-border/55 hover:border-border-strong",
        isTransientJump && !isActiveChatTarget && !isDropInside && "ring-1 ring-accent-warm/50",
        // Pending-diff cards keep their warning border instead of the neutral focus cue.
        isFocused && !isActiveChatTarget && !isDropInside && !hasPendingDiff && "border-border-strong bg-surface",
        isBeingDragged && "scale-[0.99] opacity-40"
      )}
    >
      {isDropBefore ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-[6px] right-0 left-0 z-20 flex items-center"
        >
          <span className="size-2 shrink-0 rounded-full bg-accent-warm ring-2 ring-background" />
          <span className="h-[2px] flex-1 rounded-full bg-accent-warm" />
        </div>
      ) : null}

      {isDropAfter ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-0 -bottom-[6px] left-0 z-20 flex items-center"
        >
          <span className="size-2 shrink-0 rounded-full bg-accent-warm ring-2 ring-background" />
          <span className="h-[2px] flex-1 rounded-full bg-accent-warm" />
        </div>
      ) : null}

      {isDropInside ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-2 right-2.5 z-20 inline-flex items-center gap-1 rounded-full border border-accent-warm/50 bg-surface px-2 py-0.5 font-mono text-xs font-medium text-accent-warm shadow-xs"
        >
          <CornerDownRight className="size-2.5 shrink-0" />
          <span className="max-w-44 truncate">Nest inside {node.title || "Untitled section"}</span>
        </div>
      ) : null}

      {!isFiltered && level > 0 && connector ? (
        <>
          {connector.continuingDepths.map(ancestorDepth => (
            <span
              key={`rail-${ancestorDepth}`}
              aria-hidden="true"
              style={{
                left: `${-((level - ancestorDepth) * BLUEPRINT_TREE_INDENT_PX - BLUEPRINT_TREE_RAIL_OFFSET_PX)}px`,
              }}
              className="pointer-events-none absolute -top-3 bottom-[-1px] w-px bg-border-strong/60"
            />
          ))}
          {connector.isLastSibling ? (
            <span
              aria-hidden="true"
              style={{
                left: `${-(BLUEPRINT_TREE_INDENT_PX - BLUEPRINT_TREE_RAIL_OFFSET_PX)}px`,
                width: `${BLUEPRINT_TREE_INDENT_PX - BLUEPRINT_TREE_RAIL_OFFSET_PX}px`,
              }}
              className="pointer-events-none absolute -top-3 h-[31px] rounded-bl-md border-b border-l border-border-strong/75"
            />
          ) : (
            <>
              <span
                aria-hidden="true"
                style={{
                  left: `${-(BLUEPRINT_TREE_INDENT_PX - BLUEPRINT_TREE_RAIL_OFFSET_PX)}px`,
                }}
                className="pointer-events-none absolute -top-3 bottom-[-1px] w-px bg-border-strong/75"
              />
              <span
                aria-hidden="true"
                style={{
                  left: `${-(BLUEPRINT_TREE_INDENT_PX - BLUEPRINT_TREE_RAIL_OFFSET_PX)}px`,
                  width: `${BLUEPRINT_TREE_INDENT_PX - BLUEPRINT_TREE_RAIL_OFFSET_PX}px`,
                }}
                className="pointer-events-none absolute top-[9px] h-[10px] rounded-bl-md border-b border-l border-border-strong/75"
              />
            </>
          )}
        </>
      ) : null}

      {isFiltered && parentNode ? (
        <div className="flex items-center gap-1 border-b border-border/50 bg-panel/45 px-3 py-1 font-mono text-xs text-muted-foreground">
          <CornerDownRight className="size-2.5 shrink-0 text-accent-warm" />
          <span className="truncate">Under: {parentNode.title || "Untitled section"}</span>
        </div>
      ) : null}

      {/* Card Header */}
      <div className="flex flex-col gap-1.5 px-2.5 py-2 @[480px]:flex-row @[480px]:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            draggable={!isFiltered}
            onDragStart={event => onDragStart(event, node, headingLevel)}
            onDragEnd={onDragEnd}
            onDoubleClick={event => {
              event.stopPropagation()
              onToggleCollapseSection(node.id, item, hasChildren)
            }}
            onClick={event => event.stopPropagation()}
            aria-label={
              isFiltered
                ? `Collapse or expand ${node.title}`
                : `Drag ${node.title} to reorder or double-click to collapse or expand`
            }
            title={
              isFiltered
                ? "Clear filter to reorder · Double-click to collapse"
                : "Drag to reorder · Double-click to collapse"
            }
            className={cn(
              "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/65 transition-colors",
              isFiltered
                ? "cursor-pointer hover:bg-surface-hover hover:text-foreground"
                : "cursor-grab hover:bg-surface-hover hover:text-foreground active:cursor-grabbing"
            )}
          >
            <GripVertical className="size-3.5" />
          </button>

          {hasChildren && !isFiltered ? (
            <button
              type="button"
              aria-label={isExpanded ? `Collapse children of ${node.title}` : `Expand children of ${node.title}`}
              onClick={event => {
                event.stopPropagation()
                if (isExpanded) {
                  item.collapse()
                } else {
                  item.expand()
                }
              }}
              className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              {isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            </button>
          ) : null}

          <Tooltip
            content={isActiveChatTarget ? "Targeted in chat — click to clear" : "Target section in chat"}
            side="top"
          >
            <button
              type="button"
              aria-label={
                isActiveChatTarget
                  ? `Clear ${node.title || "section"} as chat target`
                  : `Target ${node.title || "section"} in chat`
              }
              aria-pressed={isActiveChatTarget}
              onClick={event => {
                event.stopPropagation()
                onFocusNode?.(node.id)
                if (isActiveChatTarget) {
                  onResetChatTarget?.()
                } else if (onToggleChatTargetNode) {
                  onToggleChatTargetNode(node)
                } else {
                  onTargetNodeInChat?.(node)
                }
              }}
              className="group/target flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-surface-hover/70 focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "h-2.5 w-2.5 rounded-full transition-all",
                  isActiveChatTarget
                    ? "bg-accent-warm ring-[3px] ring-accent-warm/25"
                    : "bg-foreground-subtle/35 hover:bg-accent-warm/70 group-hover/target:bg-accent-warm/70"
                )}
              />
            </button>
          </Tooltip>

          {onHeadingLevelChange ? (
            <Menu>
              <Tooltip
                content={
                  headingLevel === 0
                    ? "Text section (no heading) — click to switch to heading"
                    : `Heading H${headingLevel} — click to switch to text section`
                }
                side="top"
              >
                <MenuTrigger
                  aria-label={`Section type for ${node.title || "untitled section"}`}
                  onClick={event => event.stopPropagation()}
                  className={cn(
                    "shrink-0 rounded border px-1.5 py-0.5 font-mono text-xs font-semibold transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    headingLevel === 0
                      ? "border-border-strong/75 bg-panel text-foreground-muted hover:border-accent-warm/55 hover:text-foreground"
                      : "border-border/60 bg-muted/75 text-muted-foreground hover:border-border-strong hover:text-foreground"
                  )}
                >
                  {formatSectionHeadingLabel(headingLevel)}
                </MenuTrigger>
              </Tooltip>
              <MenuContent align="start" sideOffset={4} className="w-40" onClick={event => event.stopPropagation()}>
                <MenuItem
                  onClick={() => onHeadingLevelChange(node.id, Math.min(6, level + 2) as SectionHeadingLevel)}
                  className="justify-between"
                >
                  <span className="flex items-center gap-2">
                    <span className="w-5 font-mono text-xs font-semibold text-muted-foreground">
                      H{Math.min(6, level + 2)}
                    </span>
                    <span>Heading</span>
                  </span>
                  {headingLevel !== 0 ? <Check className="size-3.5 text-accent-warm" /> : null}
                </MenuItem>
                <MenuItem onClick={() => onHeadingLevelChange(node.id, 0)} className="justify-between">
                  <span className="flex items-center gap-2">
                    <span className="w-5 font-mono text-xs font-semibold text-muted-foreground">P</span>
                    <span>Text only</span>
                  </span>
                  {headingLevel === 0 ? <Check className="size-3.5 text-accent-warm" /> : null}
                </MenuItem>
              </MenuContent>
            </Menu>
          ) : (
            <span className="shrink-0 rounded border border-border/60 bg-muted/75 px-1.5 py-0.5 font-mono text-xs font-semibold text-muted-foreground">
              {formatSectionHeadingLabel(headingLevel)}
            </span>
          )}

          <input
            ref={el => onRegisterTitleInputRef(node.id, el)}
            type="text"
            value={node.title}
            onChange={event => onTitleChange(node.id, event.target.value)}
            onBlur={onBlurText}
            onClick={event => event.stopPropagation()}
            onKeyDown={event => {
              event.stopPropagation()
              if (event.key === "Enter") {
                event.currentTarget.blur()
              }
            }}
            aria-label={`Section title for ${node.title || "untitled section"}`}
            placeholder="Section title..."
            className="min-w-0 flex-1 rounded bg-transparent px-1.5 py-0.5 text-base font-medium text-foreground placeholder:text-foreground-subtle/50 hover:bg-background/50 focus:bg-background focus:ring-1 focus:ring-ring focus:outline-none"
          />

          {showCollapsedStack ? (
            <Tooltip
              content={`Expand ${collapsedDescendantCount} nested ${collapsedDescendantCount === 1 ? "section" : "sections"}`}
              side="top"
            >
              <button
                type="button"
                aria-label={`Expand ${collapsedDescendantCount} nested ${collapsedDescendantCount === 1 ? "section" : "sections"} under ${node.title}`}
                onClick={event => {
                  event.stopPropagation()
                  item.expand()
                }}
                className="inline-flex shrink-0 items-center rounded border border-border-strong/70 bg-panel px-1.5 py-0.5 font-mono text-xs font-medium text-muted-foreground transition-colors hover:border-accent-warm/50 hover:text-foreground"
              >
                +{collapsedDescendantCount}
              </button>
            </Tooltip>
          ) : null}
        </div>

        <div
          className="flex flex-wrap items-center gap-0.5 border-t border-border/40 pt-1.5 @[480px]:shrink-0 @[480px]:flex-nowrap @[480px]:border-t-0 @[480px]:pt-0"
          onClick={event => event.stopPropagation()}
        >
          {hasGenerateSectionAction ? (
            <Tooltip
              content={canRunAgentActions ? `Draft "${node.title || "section"}"` : agentDisabledReason}
              side="top"
            >
              <button
                type="button"
                disabled={!canRunAgentActions}
                aria-label={`Generate section ${node.title}`}
                onClick={() => onGenerateSection(node.id, headingLevel)}
                className="rounded p-1 text-accent-warm transition-colors hover:bg-accent-warm-soft disabled:pointer-events-none disabled:opacity-40"
              >
                <Sparkles className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}

          {hasChildren && hasGenerateBranchAction ? (
            <Tooltip
              content={canRunAgentActions ? `Draft "${node.title}" and subsections` : agentDisabledReason}
              side="top"
            >
              <button
                type="button"
                disabled={!canRunAgentActions}
                aria-label={`Generate branch ${node.title}`}
                onClick={() => onGenerateBranch(node.id)}
                className="rounded p-1 text-accent-warm transition-colors hover:bg-accent-warm-soft disabled:pointer-events-none disabled:opacity-40"
              >
                <Layers className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}

          <Tooltip content={isPromptCollapsed ? "Show notes" : "Hide notes"} side="top">
            <button
              type="button"
              aria-label={isPromptCollapsed ? "Show prompt" : "Hide prompt"}
              onClick={() => onTogglePromptCollapsed(node.id)}
              className={cn(
                "rounded p-1 text-muted-foreground/80 transition-colors hover:bg-surface-hover hover:text-foreground",
                !isPromptCollapsed && node.prompt.trim().length > 0 && "text-accent-warm"
              )}
            >
              <MessageSquareText className="size-3.5" />
            </button>
          </Tooltip>

          {canAddChild ? (
            <Tooltip content={`Add H${Math.min(6, headingLevel + 1)} subsection`} side="top">
              <button
                type="button"
                aria-label={`Add child section under ${node.title}`}
                onClick={() => onAddChildSection(node.id)}
                className="rounded p-1 text-muted-foreground/80 transition-colors hover:bg-surface-hover hover:text-foreground"
              >
                <Plus className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}

          {canOutdent ? (
            <Tooltip content="Move out one level" side="top">
              <button
                type="button"
                aria-label={`Outdent ${node.title}`}
                onClick={() => onOutdentNode(node.id)}
                className="inline-flex rounded p-1 text-muted-foreground/80 transition-colors hover:bg-surface-hover hover:text-foreground"
              >
                <ArrowLeftToLine className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}

          {canIndent ? (
            <Tooltip content="Nest under previous section" side="top">
              <button
                type="button"
                aria-label={`Indent ${node.title}`}
                onClick={() => onIndentNode(node.id)}
                className="inline-flex rounded p-1 text-muted-foreground/80 transition-colors hover:bg-surface-hover hover:text-foreground"
              >
                <ArrowRightToLine className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}

          <Tooltip
            content={isLinkedToDraft ? "Remove from outline (keeps text in Draft)" : "Remove section"}
            side="top"
          >
            <button
              type="button"
              aria-label={`Delete section ${node.title}`}
              onClick={() => onDeleteNode(node.id)}
              className="rounded p-1 text-muted-foreground/80 transition-colors hover:bg-destructive/15 hover:text-destructive"
            >
              <Trash2 className="size-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Unlinked Auto-Recovery Notice */}
      {node.status === "unlinked" ? (
        <div
          onClick={event => event.stopPropagation()}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-destructive/25 bg-destructive/8 px-3 py-1.5 text-xs"
        >
          <span className="flex items-center gap-1.5 text-destructive">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>Heading missing from file. Notes kept.</span>
          </span>
          <div className="flex items-center gap-1">
            {hasGenerateSectionAction ? (
              <Button
                variant="accent"
                size="xs"
                disabled={!canRunAgentActions}
                onClick={() => onGenerateSection(node.id, headingLevel)}
              >
                <Sparkles className="size-3" />
                <span>Regenerate</span>
              </Button>
            ) : null}
            <Button variant="secondary" size="xs" onClick={() => onKeepUnlinkedForRegen(node.id)}>
              <RotateCcw className="size-3" />
              <span>Keep for regen</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => onDeleteNode(node.id)}
              className="text-destructive hover:bg-destructive/15 hover:text-destructive"
            >
              <Trash2 className="size-3" />
              <span>Remove</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Flush Auto-Growing Writing Prompt */}
      {!isPromptCollapsed ? (
        <div onClick={event => event.stopPropagation()} className="border-t border-border/40 px-3.5 py-2.5">
          <AutoGrowTextarea
            minRows={1}
            value={node.prompt}
            onChange={event => onPromptChange(node.id, event.target.value)}
            onBlur={onBlurText}
            onKeyDown={event => {
              event.stopPropagation()
            }}
            aria-label={`Writing prompt for ${node.title}`}
            placeholder="Notes or instructions for this section..."
            className="min-h-[1.75rem] text-sm leading-relaxed text-foreground/90 placeholder:text-foreground-subtle/50"
          />
        </div>
      ) : null}

      {/* Expandable Read-Only Draft Prose Preview */}
      {isProsePreviewOpen && hasDraftedProse ? (
        <div onClick={event => event.stopPropagation()} className="border-t border-border/45 bg-panel/35 px-3.5 py-2">
          <div className="mb-1 font-mono text-xs text-foreground-subtle/70">Draft preview</div>
          <div className="loreloom-chat-md max-h-28 overflow-y-auto rounded border border-border/50 bg-background/65 px-2.5 py-2 text-sm leading-relaxed text-foreground/90">
            <SafeMarkdown>{sectionBody}</SafeMarkdown>
          </div>
        </div>
      ) : null}

      {/* Slim Card Footer: Diff (takes precedence) or non-synced status on left, Preview & Go to Section on right */}
      {showFooter ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/40 bg-panel/25 px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5" onClick={event => event.stopPropagation()}>
            {showDiffBadge && pendingProposal && onReviewProposal ? (
              <Tooltip content="Review pending diff" side="top">
                <button
                  type="button"
                  onClick={() => onReviewProposal(pendingProposal.id)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-status-warn/45 bg-status-warn/12 px-1.5 py-0.5 font-mono text-xs font-medium text-status-warn transition-colors hover:bg-status-warn/20"
                >
                  <FileDiff className="size-2.5" />
                  <span>Diff</span>
                </button>
              </Tooltip>
            ) : showStatusBadge ? (
              <Badge
                variant="outline"
                title={statusMeta.title}
                className={cn("shrink-0 whitespace-nowrap font-mono text-xs", statusMeta.className)}
              >
                {statusMeta.label}
              </Badge>
            ) : null}
          </div>

          <div className="flex items-center gap-2.5" onClick={event => event.stopPropagation()}>
            {hasDraftedProse ? (
              <button
                type="button"
                aria-expanded={isProsePreviewOpen}
                onClick={() => onToggleProsePreview(node.id)}
                className={cn(
                  "inline-flex items-center gap-1 transition-colors",
                  isProsePreviewOpen ? "text-accent-warm" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {isProsePreviewOpen ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                <span>{isProsePreviewOpen ? "Hide preview" : "Preview"}</span>
              </button>
            ) : null}

            {showGoToSection && gutterItem ? (
              <button
                type="button"
                aria-label={`Open in Draft: ${node.title}`}
                onClick={() => onJumpToDraftSection(gutterItem)}
                className="inline-flex items-center gap-0.5 text-muted-foreground transition-colors hover:text-accent-warm"
              >
                <span>Go to section</span>
                <ArrowUpRight className="size-3" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Stacked card edges offset cleanly below the parent card's bottom border */}
      {showCollapsedStack ? (
        <div
          aria-hidden="true"
          data-testid="collapsed-card-stack"
          data-layers={stackLayers}
          className="pointer-events-none absolute top-[calc(100%+1px)] right-0 left-0"
        >
          <div className="mx-2.5 h-[8px] rounded-b-md border-x border-b border-border-strong/80 bg-surface shadow-xs" />
          {stackLayers >= 2 ? (
            <div className="mx-5 h-[7px] rounded-b-md border-x border-b border-border-strong/65 bg-surface" />
          ) : null}
          {stackLayers >= 3 ? (
            <div className="mx-7 h-[6px] rounded-b-md border-x border-b border-border-strong/50 bg-surface" />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Memoized Blueprint section card isolating per-node edits, drag overlays, and prose preview toggles. */
export const BlueprintCard = memo(BlueprintCardInner)
