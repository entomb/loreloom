import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { DragEvent, TextareaHTMLAttributes } from "react"
import { expandAllFeature, hotkeysCoreFeature, selectionFeature, syncDataLoaderFeature } from "@headless-tree/core"
import type { ItemInstance } from "@headless-tree/core"
import { useTree } from "@headless-tree/react"
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CornerDownRight,
  Eye,
  EyeOff,
  FileDiff,
  FileText,
  Filter,
  GripVertical,
  Layers,
  Loader2,
  MessageSquarePlus,
  MessageSquareText,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react"
import type { ArticleSidecarResponse, ReorderDraftResponse, WorkspaceFileResponse } from "@shared/api-contracts"
import type {
  BlueprintNode,
  ChatTarget,
  EditProposal,
  NodeStatus,
  ParsedMarkdownSection,
  SectionGutterItem,
} from "@shared/domain-types"
import { SafeMarkdown } from "@/components/safe-markdown"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import type { UpdateBlueprintOptions } from "@/hooks/use-article"
import { isApiErrorCode } from "@/lib/api"
import {
  MAX_BLUEPRINT_DEPTH,
  applyBlueprintDropIntent,
  buildBlueprintChildrenMap,
  canDropAtBlueprintRoot,
  computeBlueprintDropIntent,
  countBlueprintDescendants,
  getBlueprintNodeDepth,
  getBlueprintSubtreeHeight,
  isBlueprintDescendant,
  moveBlueprintNodes,
  normalizeBlueprintTree,
} from "@/lib/blueprint-dnd"
import type { BlueprintDropIntent } from "@/lib/blueprint-dnd"
import { cn } from "@/lib/utils"

const ROOT_ITEM_ID = "__blueprint_root__"
const TREE_INDENT_PX = 24
const TREE_RAIL_OFFSET_PX = 10
const TEXT_SAVE_DEBOUNCE_MS = 550
const AUTO_EXPAND_HOVER_MS = 450
const JUMP_HIGHLIGHT_MS = 1600
const DRAG_DATA_MIME = "application/x-loreloom-blueprint-node"

type BlueprintStatusFilter = "all" | "empty" | "stale" | "synced" | "unlinked" | "draft"

export interface BlueprintGenerationNode {
  node: BlueprintNode
  headingLevel: number
}

export interface BlueprintTreeProps {
  article: ArticleSidecarResponse
  workspacePath?: string | null
  activeFileHash: string
  isSaving: boolean
  isReordering: boolean
  isReconciling: boolean
  error: string | null
  focusedNodeId?: string | null
  activeChatTarget?: ChatTarget
  pendingProposals?: EditProposal[]
  isAgentReady?: boolean
  isAgentBusy?: boolean
  onClearError: () => void
  onUpdateBlueprint: (
    nodes: BlueprintNode[],
    thesis?: string,
    options?: UpdateBlueprintOptions
  ) => Promise<ArticleSidecarResponse | null>
  onReorderDraft: (expectedHash?: string) => Promise<ReorderDraftResponse | null>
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
  onReviewProposal?: (proposalId: string) => void
}

interface TreeNodeRecord {
  id: string
  node: BlueprintNode | null
  childrenIds: string[]
}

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
    className: "border-status-warn/40 bg-accent-warm-soft text-accent-warm",
    title: "Notes changed since last sync",
  },
  unlinked: {
    label: "unlinked",
    className: "border-destructive/40 bg-destructive/10 text-destructive",
    title: "Heading missing from file",
  },
}

interface AutoGrowTextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "rows"> {
  value: string
  minRows?: number
}

/**
 * Flush auto-growing textarea that tracks exact scrollHeight across mount, value edits,
 * card expand transitions, and container width resizes without inner scrollbars.
 */
function AutoGrowTextarea({ value, minRows = 1, className, ...props }: AutoGrowTextareaProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const syncHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) {
      return
    }
    el.style.height = "auto"
    el.style.height = `${el.scrollHeight}px`
  }, [])

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) {
      return
    }
    // Re-measure whenever the controlled string value updates.
    if (el.value !== value) {
      el.value = value
    }
    el.style.height = "auto"
    el.style.height = `${el.scrollHeight}px`
  }, [value])

  useEffect(() => {
    const el = textareaRef.current
    if (!el || typeof ResizeObserver === "undefined") {
      return
    }
    const observer = new ResizeObserver(() => {
      syncHeight()
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [syncHeight])

  return (
    <textarea
      ref={textareaRef}
      rows={minRows}
      value={value}
      className={cn(
        "block w-full resize-none overflow-hidden border-0 bg-transparent p-0 shadow-none focus:ring-0 focus:outline-none",
        className
      )}
      {...props}
    />
  )
}

/**
 * Builds an off-screen full-card drag ghost styled with active theme CSS custom properties
 * so dragging a handle previews a sleek section card rectangle instead of a tiny grip icon.
 */
function createBlueprintDragGhost(params: {
  headingLevel: number
  title: string
  descendantCount: number
  cardWidth: number
}): HTMLDivElement {
  const { headingLevel, title, descendantCount, cardWidth } = params
  const ghost = document.createElement("div")
  const clampedWidth = Math.max(220, Math.min(Math.round(cardWidth), 420))

  ghost.style.position = "fixed"
  ghost.style.top = "-1000px"
  ghost.style.left = "-1000px"
  ghost.style.width = `${clampedWidth}px`
  ghost.style.pointerEvents = "none"
  ghost.style.zIndex = "9999"
  ghost.style.display = "flex"
  ghost.style.alignItems = "center"
  ghost.style.gap = "8px"
  ghost.style.padding = "10px 12px"
  ghost.style.borderRadius = "8px"
  ghost.style.border = "1.5px solid var(--accent-warm)"
  ghost.style.backgroundColor = "var(--surface)"
  ghost.style.color = "var(--foreground)"
  ghost.style.boxShadow = "var(--shadow-elevated)"
  ghost.style.fontFamily = "var(--font-sans)"

  const levelBadge = document.createElement("span")
  levelBadge.textContent = `H${headingLevel}`
  levelBadge.style.flexShrink = "0"
  levelBadge.style.padding = "2px 6px"
  levelBadge.style.borderRadius = "4px"
  levelBadge.style.border = "1px solid var(--border-strong)"
  levelBadge.style.backgroundColor = "var(--muted)"
  levelBadge.style.color = "var(--muted-foreground)"
  levelBadge.style.fontFamily = "var(--font-mono)"
  levelBadge.style.fontSize = "10px"
  levelBadge.style.fontWeight = "600"
  ghost.append(levelBadge)

  const titleEl = document.createElement("span")
  titleEl.textContent = title.trim() || "Untitled section"
  titleEl.style.flex = "1"
  titleEl.style.minWidth = "0"
  titleEl.style.overflow = "hidden"
  titleEl.style.textOverflow = "ellipsis"
  titleEl.style.whiteSpace = "nowrap"
  titleEl.style.fontSize = "13px"
  titleEl.style.fontWeight = "500"
  ghost.append(titleEl)

  if (descendantCount > 0) {
    const nestedPill = document.createElement("span")
    nestedPill.textContent = `+${descendantCount} nested`
    nestedPill.style.flexShrink = "0"
    nestedPill.style.padding = "2px 6px"
    nestedPill.style.borderRadius = "9999px"
    nestedPill.style.backgroundColor = "var(--accent-warm-soft)"
    nestedPill.style.color = "var(--accent-warm)"
    nestedPill.style.fontFamily = "var(--font-mono)"
    nestedPill.style.fontSize = "10px"
    nestedPill.style.fontWeight = "600"
    ghost.append(nestedPill)
  }

  return ghost
}

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) {
    return 0
  }
  return trimmed.split(/\s+/).length
}

interface TreeConnectorGeometry {
  /** Ancestor vertical rail depths that continue past this row because an ancestor has later visible siblings. */
  continuingDepths: number[]
  /** True when this node is the last visible sibling under its immediate parent. */
  isLastSibling: boolean
}

/**
 * Computes pixel-aligned vertical/L-shaped connector geometry across the currently visible tree rows
 * so nested `A -> (B, C)` hierarchy lines bridge gaps cleanly without dangling guides.
 */
function computeTreeConnectors(
  items: readonly ItemInstance<TreeNodeRecord>[]
): ReadonlyMap<string, TreeConnectorGeometry> {
  const metaList = items.map(item => {
    const node = item.getItemData().node
    return {
      id: item.getId(),
      level: item.getItemMeta().level,
      parentId: node?.parentId ?? null,
    }
  })

  const isLastById = new Map<string, boolean>()
  for (let i = 0; i < metaList.length; i += 1) {
    const current = metaList[i]
    if (!current) {
      continue
    }
    let hasLaterSibling = false
    for (let j = i + 1; j < metaList.length; j += 1) {
      const candidate = metaList[j]
      if (!candidate || candidate.level < current.level) {
        break
      }
      if (candidate.level === current.level && candidate.parentId === current.parentId) {
        hasLaterSibling = true
        break
      }
    }
    isLastById.set(current.id, !hasLaterSibling)
  }

  const result = new Map<string, TreeConnectorGeometry>()
  // Stack tracks the active ancestor ID at each depth while walking visible items in pre-order.
  const activeAncestorAtDepth: string[] = []

  for (const current of metaList) {
    activeAncestorAtDepth.length = current.level
    const continuingDepths: number[] = []
    for (let depth = 0; depth < current.level - 1; depth += 1) {
      const ancestorId = activeAncestorAtDepth[depth + 1]
      if (ancestorId && !isLastById.get(ancestorId)) {
        continuingDepths.push(depth)
      }
    }
    result.set(current.id, {
      continuingDepths,
      isLastSibling: isLastById.get(current.id) ?? true,
    })
    activeAncestorAtDepth[current.level] = current.id
  }

  return result
}

function createNodeId(): string {
  const bytes = new Uint8Array(4)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  const hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("")
  return `sec_${hex}`
}

function buildTreeIndex(nodes: readonly BlueprintNode[]): Map<string, TreeNodeRecord> {
  const childrenMap = buildBlueprintChildrenMap(nodes)
  const map = new Map<string, TreeNodeRecord>()
  map.set(ROOT_ITEM_ID, {
    id: ROOT_ITEM_ID,
    node: null,
    childrenIds: childrenMap.get(null) ?? [],
  })

  for (const node of nodes) {
    map.set(node.id, {
      id: node.id,
      node,
      childrenIds: childrenMap.get(node.id) ?? [],
    })
  }

  return map
}

function isSameDropIntent(a: BlueprintDropIntent | null, b: BlueprintDropIntent | null): boolean {
  if (a === b) {
    return true
  }
  if (!a || !b) {
    return false
  }
  return (
    a.targetNodeId === b.targetNodeId &&
    a.position === b.position &&
    a.targetParentId === b.targetParentId &&
    a.insertionIndex === b.insertionIndex
  )
}

/**
 * Interactive Blueprint Tree built on @headless-tree/react with a full-card drag-ghost sorter,
 * unambiguous target/diff border grammar, flush auto-growing prompt fields, double-click handle
 * collapse/expand, ghost "Add section" footer card, and deterministic Draft order sync.
 */
export function BlueprintTree({
  article,
  workspacePath = null,
  activeFileHash,
  isSaving,
  isReordering,
  isReconciling,
  error,
  focusedNodeId,
  activeChatTarget,
  pendingProposals = [],
  isAgentReady = false,
  isAgentBusy = false,
  onClearError,
  onUpdateBlueprint,
  onReorderDraft,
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
  onReviewProposal,
}: BlueprintTreeProps) {
  const [localNodes, setLocalNodes] = useState<BlueprintNode[]>(() => normalizeBlueprintTree(article.sidecar.nodes))
  const [localThesis, setLocalThesis] = useState<string>(article.sidecar.thesis)
  const [collapsedPrompts, setCollapsedPrompts] = useState<Set<string>>(() => new Set())
  const [expandedProsePreviews, setExpandedProsePreviews] = useState<Set<string>>(() => new Set())
  const [statusFilter, setStatusFilter] = useState<BlueprintStatusFilter>("all")
  const [clearedJumpNodeId, setClearedJumpNodeId] = useState<string | null>(null)
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null)
  const [dropIntent, setDropIntent] = useState<BlueprintDropIntent | null>(null)
  const [isRootDropOver, setIsRootDropOver] = useState(false)
  const [hasUnsavedText, setHasUnsavedText] = useState(false)
  const [lastSaveFailed, setLastSaveFailed] = useState(false)
  const [revisionConflict, setRevisionConflict] = useState<string | null>(null)

  const localNodesRef = useRef(localNodes)
  const localThesisRef = useRef(localThesis)
  const isFilteredRef = useRef(false)
  const pendingFocusTitleIdRef = useRef<string | null>(null)
  const draggingNodeIdRef = useRef<string | null>(null)
  const dropIntentRef = useRef<BlueprintDropIntent | null>(null)
  const dragGhostRef = useRef<HTMLDivElement | null>(null)
  const autoExpandTimerRef = useRef<number | null>(null)
  const currentTargetRef = useRef({
    workspacePath: workspacePath ?? null,
    filePath: article.sidecar.filePath,
    articleId: article.sidecar.articleId,
    revision: article.revision,
  })
  const latestArticleRef = useRef(article)
  const onUpdateBlueprintRef = useRef(onUpdateBlueprint)
  const saveTimerRef = useRef<number | null>(null)
  const pendingTextSaveRef = useRef(false)
  const hasUnsavedTextRef = useRef(false)
  const revisionConflictRef = useRef<string | null>(null)
  const dirtyVersionRef = useRef(0)
  const cardRefs = useRef(new Map<string, HTMLDivElement>())
  const titleInputRefs = useRef(new Map<string, HTMLInputElement>())

  const isFiltered = statusFilter !== "all"

  useEffect(() => {
    localNodesRef.current = localNodes
    localThesisRef.current = localThesis
    isFilteredRef.current = isFiltered
  }, [isFiltered, localNodes, localThesis])

  useEffect(() => {
    onUpdateBlueprintRef.current = onUpdateBlueprint
    hasUnsavedTextRef.current = hasUnsavedText
    revisionConflictRef.current = revisionConflict
  }, [hasUnsavedText, onUpdateBlueprint, revisionConflict])

  useEffect(() => {
    draggingNodeIdRef.current = draggingNodeId
  }, [draggingNodeId])

  useEffect(() => {
    dropIntentRef.current = dropIntent
  }, [dropIntent])

  const clearSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
  }, [])

  const clearAutoExpandTimer = useCallback(() => {
    if (autoExpandTimerRef.current !== null) {
      window.clearTimeout(autoExpandTimerRef.current)
      autoExpandTimerRef.current = null
    }
  }, [])

  const cleanupDragGhost = useCallback(() => {
    if (dragGhostRef.current) {
      dragGhostRef.current.remove()
      dragGhostRef.current = null
    }
  }, [])

  const resetDragState = useCallback(() => {
    clearAutoExpandTimer()
    cleanupDragGhost()
    draggingNodeIdRef.current = null
    dropIntentRef.current = null
    setDraggingNodeId(null)
    setDropIntent(null)
    setIsRootDropOver(false)
  }, [cleanupDragGhost, clearAutoExpandTimer])

  const flushOutgoingArticleSave = useCallback(() => {
    clearSaveTimer()
    if (!pendingTextSaveRef.current || revisionConflictRef.current !== null) {
      return
    }
    const outgoingTarget = currentTargetRef.current
    const nodesToSave = localNodesRef.current
    const thesisToSave = localThesisRef.current
    pendingTextSaveRef.current = false
    void onUpdateBlueprintRef
      .current(nodesToSave, thesisToSave, {
        filePath: outgoingTarget.filePath,
        workspacePath: outgoingTarget.workspacePath,
        expectedRevision: outgoingTarget.revision,
      })
      .catch(() => {})
  }, [clearSaveTimer])

  // Sync local blueprint state when switching articles or receiving fresh server reconciliation updates.
  useEffect(() => {
    latestArticleRef.current = article
    const prevTarget = currentTargetRef.current
    const nextWorkspacePath = workspacePath ?? null
    const switchedArticle =
      article.sidecar.filePath !== prevTarget.filePath ||
      article.sidecar.articleId !== prevTarget.articleId ||
      nextWorkspacePath !== prevTarget.workspacePath

    if (switchedArticle) {
      // Flush pending debounced edits against the outgoing article before adopting the next one (NEW-1).
      flushOutgoingArticleSave()
      resetDragState()
      pendingTextSaveRef.current = false
      hasUnsavedTextRef.current = false
      revisionConflictRef.current = null
      dirtyVersionRef.current = 0
      currentTargetRef.current = {
        workspacePath: nextWorkspacePath,
        filePath: article.sidecar.filePath,
        articleId: article.sidecar.articleId,
        revision: article.revision,
      }
      const normalized = normalizeBlueprintTree(article.sidecar.nodes)
      localNodesRef.current = normalized
      localThesisRef.current = article.sidecar.thesis
      setHasUnsavedText(false)
      setLastSaveFailed(false)
      setRevisionConflict(null)
      setLocalNodes(normalized)
      setLocalThesis(article.sidecar.thesis)
      setCollapsedPrompts(new Set())
      setExpandedProsePreviews(new Set())
      setStatusFilter("all")
      return
    }

    if (pendingTextSaveRef.current || hasUnsavedTextRef.current) {
      if (article.revision !== prevTarget.revision) {
        // Pause debounced autosave instead of silently overwriting a concurrent AI/external blueprint update.
        clearSaveTimer()
        revisionConflictRef.current = "Outline changed externally while you were editing."
        setRevisionConflict("Outline changed externally while you were editing.")
      }
      return
    }

    currentTargetRef.current = {
      ...prevTarget,
      revision: article.revision,
    }
    const normalized = normalizeBlueprintTree(article.sidecar.nodes)
    localNodesRef.current = normalized
    localThesisRef.current = article.sidecar.thesis
    setLocalNodes(normalized)
    setLocalThesis(article.sidecar.thesis)
  }, [article, clearSaveTimer, flushOutgoingArticleSave, resetDragState, workspacePath])

  // Flush pending debounced text edits and clean up timers/drag artifacts on unmount (NEW-1).
  useEffect(
    () => () => {
      flushOutgoingArticleSave()
      clearAutoExpandTimer()
      cleanupDragGhost()
    },
    [cleanupDragGhost, clearAutoExpandTimer, flushOutgoingArticleSave]
  )

  const persistNow = useCallback(
    async (
      nodesToSave: BlueprintNode[],
      thesisToSave: string,
      options: { expectedRevisionOverride?: string } = {}
    ): Promise<boolean> => {
      clearSaveTimer()
      const target = currentTargetRef.current
      const expectedRevision = options.expectedRevisionOverride ?? target.revision
      const version = dirtyVersionRef.current
      pendingTextSaveRef.current = false

      try {
        const updated = await onUpdateBlueprint(nodesToSave, thesisToSave, {
          filePath: target.filePath,
          workspacePath: target.workspacePath,
          expectedRevision,
        })
        const stillSameArticle =
          currentTargetRef.current.filePath === target.filePath &&
          currentTargetRef.current.articleId === target.articleId &&
          currentTargetRef.current.workspacePath === target.workspacePath
        if (!stillSameArticle) {
          return true
        }
        if (updated) {
          currentTargetRef.current = {
            ...currentTargetRef.current,
            revision: updated.revision,
          }
        }
        setLastSaveFailed(false)
        revisionConflictRef.current = null
        setRevisionConflict(null)
        if (dirtyVersionRef.current === version) {
          hasUnsavedTextRef.current = false
          setHasUnsavedText(false)
        }
        return true
      } catch (saveError) {
        const stillSameArticle =
          currentTargetRef.current.filePath === target.filePath &&
          currentTargetRef.current.articleId === target.articleId &&
          currentTargetRef.current.workspacePath === target.workspacePath
        if (stillSameArticle) {
          // Retain dirty state so failed or conflicting saves are never silently cleared (NEW-1).
          pendingTextSaveRef.current = true
          hasUnsavedTextRef.current = true
          setHasUnsavedText(true)
          if (isApiErrorCode(saveError, "BLUEPRINT_CONFLICT")) {
            const conflictMessage = "Outline changed externally while you were editing."
            revisionConflictRef.current = conflictMessage
            setRevisionConflict(conflictMessage)
            setLastSaveFailed(false)
          } else {
            setLastSaveFailed(true)
          }
        }
        return false
      }
    },
    [clearSaveTimer, onUpdateBlueprint]
  )

  const scheduleTextPersist = useCallback(() => {
    clearSaveTimer()
    dirtyVersionRef.current += 1
    pendingTextSaveRef.current = true
    hasUnsavedTextRef.current = true
    setHasUnsavedText(true)
    setLastSaveFailed(false)
    if (revisionConflictRef.current !== null) {
      // Wait for explicit user conflict resolution instead of auto-clobbering concurrent edits.
      return
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      void persistNow(localNodesRef.current, localThesisRef.current)
    }, TEXT_SAVE_DEBOUNCE_MS)
  }, [clearSaveTimer, persistNow])

  const flushTextPersist = useCallback(() => {
    if (!pendingTextSaveRef.current || revisionConflictRef.current !== null) {
      return
    }
    void persistNow(localNodesRef.current, localThesisRef.current)
  }, [persistNow])

  const handleReloadLatestBlueprint = useCallback(() => {
    clearSaveTimer()
    const latest = latestArticleRef.current
    pendingTextSaveRef.current = false
    hasUnsavedTextRef.current = false
    revisionConflictRef.current = null
    dirtyVersionRef.current += 1
    currentTargetRef.current = {
      workspacePath: workspacePath ?? null,
      filePath: latest.sidecar.filePath,
      articleId: latest.sidecar.articleId,
      revision: latest.revision,
    }
    const normalized = normalizeBlueprintTree(latest.sidecar.nodes)
    localNodesRef.current = normalized
    localThesisRef.current = latest.sidecar.thesis
    setLocalNodes(normalized)
    setLocalThesis(latest.sidecar.thesis)
    setHasUnsavedText(false)
    setLastSaveFailed(false)
    setRevisionConflict(null)
    onClearError()
  }, [clearSaveTimer, onClearError, workspacePath])

  const handleOverwriteBlueprintConflict = useCallback(() => {
    onClearError()
    void persistNow(localNodesRef.current, localThesisRef.current, {
      expectedRevisionOverride: latestArticleRef.current.revision,
    })
  }, [onClearError, persistNow])

  const childrenById = useMemo(() => buildBlueprintChildrenMap(localNodes), [localNodes])
  const indexMap = useMemo(() => buildTreeIndex(localNodes), [localNodes])
  const nodeById = useMemo(() => new Map(localNodes.map(node => [node.id, node])), [localNodes])
  const gutterByNodeId = useMemo(
    () => new Map(article.sectionGutter.map(item => [item.nodeId, item])),
    [article.sectionGutter]
  )
  const pendingProposalByNodeId = useMemo(() => {
    const map = new Map<string, EditProposal>()
    for (const proposal of pendingProposals) {
      if (proposal.status === "pending" && proposal.nodeId) {
        map.set(proposal.nodeId, proposal)
      }
    }
    return map
  }, [pendingProposals])

  const collectBranchEntries = useCallback((rootId: string): BlueprintGenerationNode[] => {
    const currentNodes = normalizeBlueprintTree(localNodesRef.current)
    const currentChildren = buildBlueprintChildrenMap(currentNodes)
    const currentById = new Map(currentNodes.map(node => [node.id, node]))
    const entries: BlueprintGenerationNode[] = []

    const visit = (id: string): void => {
      const node = currentById.get(id)
      if (!node) {
        return
      }
      const depth = Math.max(0, getBlueprintNodeDepth(id, currentById))
      entries.push({ node, headingLevel: Math.min(6, depth + 2) })
      for (const childId of currentChildren.get(id) ?? []) {
        visit(childId)
      }
    }

    visit(rootId)
    return entries
  }, [])

  const handleTriggerGenerateSection = useCallback(
    async (nodeId: string, headingLevel: number): Promise<void> => {
      if (!onGenerateSection) {
        return
      }
      if (pendingTextSaveRef.current) {
        await persistNow(localNodesRef.current, localThesisRef.current)
      }
      const latestNode = localNodesRef.current.find(item => item.id === nodeId)
      if (!latestNode) {
        return
      }
      await onGenerateSection(latestNode, headingLevel)
    },
    [onGenerateSection, persistNow]
  )

  const handleTriggerGenerateBranch = useCallback(
    async (rootId: string): Promise<void> => {
      if (!onGenerateBranch) {
        return
      }
      if (pendingTextSaveRef.current) {
        await persistNow(localNodesRef.current, localThesisRef.current)
      }
      const branchEntries = collectBranchEntries(rootId)
      const rootEntry = branchEntries[0]
      if (!rootEntry) {
        return
      }
      await onGenerateBranch(rootEntry.node, branchEntries)
    },
    [collectBranchEntries, onGenerateBranch, persistNow]
  )

  const handleTriggerGenerateAll = useCallback(async (): Promise<void> => {
    if (!onGenerateAll) {
      return
    }
    if (pendingTextSaveRef.current) {
      await persistNow(localNodesRef.current, localThesisRef.current)
    }
    const ordered = normalizeBlueprintTree(localNodesRef.current)
    const byId = new Map(ordered.map(node => [node.id, node]))
    const candidates: BlueprintGenerationNode[] = ordered
      .filter(node => node.status === "empty" || node.status === "stale" || node.status === "unlinked")
      .map(node => ({
        node,
        headingLevel: Math.min(6, Math.max(0, getBlueprintNodeDepth(node.id, byId)) + 2),
      }))
    if (candidates.length === 0) {
      return
    }
    await onGenerateAll(candidates)
  }, [onGenerateAll, persistNow])

  const handleTriggerSmoothTransitions = useCallback(async (): Promise<void> => {
    if (!onSmoothTransitions) {
      return
    }
    if (pendingTextSaveRef.current) {
      await persistNow(localNodesRef.current, localThesisRef.current)
    }
    const ordered = normalizeBlueprintTree(localNodesRef.current)
    const byId = new Map(ordered.map(node => [node.id, node]))
    const entries: BlueprintGenerationNode[] = ordered.map(node => ({
      node,
      headingLevel: Math.min(6, Math.max(0, getBlueprintNodeDepth(node.id, byId)) + 2),
    }))
    if (entries.length < 2) {
      return
    }
    await onSmoothTransitions(entries)
  }, [onSmoothTransitions, persistNow])

  const tree = useTree<TreeNodeRecord>({
    rootItemId: ROOT_ITEM_ID,
    dataLoader: {
      getItem: itemId =>
        indexMap.get(itemId) ?? {
          id: itemId,
          node: null,
          childrenIds: [],
        },
      getChildren: itemId => indexMap.get(itemId)?.childrenIds ?? [],
    },
    getItemName: item => item.getItemData().node?.title ?? "Untitled section",
    // Every blueprint node can host nested child subsections (`A -> (B, C)`).
    isItemFolder: () => true,
    indent: TREE_INDENT_PX,
    features: [syncDataLoaderFeature, selectionFeature, hotkeysCoreFeature, expandAllFeature],
  })

  // Rebuild headless-tree whenever the blueprint node hierarchy changes and keep parent sections expanded by default.
  const expandedInitializedForRef = useRef<string | null>(null)
  const articleTreeIdentity = `${workspacePath ?? ""}\0${article.sidecar.articleId}\0${article.sidecar.filePath}`
  useEffect(() => {
    if (indexMap.size > 0) {
      tree.rebuildTree()
    }
    if (expandedInitializedForRef.current !== articleTreeIdentity && localNodes.length > 0) {
      expandedInitializedForRef.current = articleTreeIdentity
      tree.expandAll()
    }
  }, [articleTreeIdentity, indexMap, localNodes.length, tree])

  const items = tree.getItems()
  const visibleItems = useMemo(() => {
    if (!isFiltered) {
      return items
    }
    return items.filter(item => item.getItemData().node?.status === statusFilter)
  }, [isFiltered, items, statusFilter])

  // Scroll to and briefly highlight a node when jumping from the Draft section gutter without leaving a stuck border.
  useEffect(() => {
    if (!focusedNodeId) {
      return
    }
    const card = cardRefs.current.get(focusedNodeId)
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" })
    }
    const timer = window.setTimeout(() => {
      setClearedJumpNodeId(focusedNodeId)
    }, JUMP_HIGHLIGHT_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [focusedNodeId])

  // Auto-expand collapsed target parent after hovering the middle nest zone briefly during drag.
  useEffect(() => {
    clearAutoExpandTimer()
    if (!dropIntent || dropIntent.position !== "inside") {
      return
    }
    const targetItem = tree.getItemInstance(dropIntent.targetNodeId)
    const hasChildren = (childrenById.get(dropIntent.targetNodeId)?.length ?? 0) > 0
    if (!targetItem || !hasChildren || targetItem.isExpanded()) {
      return
    }
    autoExpandTimerRef.current = window.setTimeout(() => {
      autoExpandTimerRef.current = null
      targetItem.expand()
    }, AUTO_EXPAND_HOVER_MS)
    return clearAutoExpandTimer
  }, [childrenById, clearAutoExpandTimer, dropIntent, tree])

  const handleAddSection = useCallback(
    (parentId: string | null) => {
      if (parentId !== null) {
        const parentDepth = getBlueprintNodeDepth(parentId, nodeById)
        if (parentDepth + 1 > MAX_BLUEPRINT_DEPTH) {
          return
        }
        const parentItem = tree.getItemInstance(parentId)
        if (parentItem && !parentItem.isExpanded()) {
          parentItem.expand()
        }
      }

      const siblings = localNodesRef.current.filter(node => node.parentId === parentId)
      const newNode: BlueprintNode = {
        id: createNodeId(),
        parentId,
        order: siblings.length,
        title: parentId ? "New subsection" : "New section",
        prompt: "",
        status: "empty",
        anchor: null,
      }

      const nextNodes = normalizeBlueprintTree([...localNodesRef.current, newNode])
      localNodesRef.current = nextNodes
      pendingFocusTitleIdRef.current = newNode.id
      setLocalNodes(nextNodes)
      setStatusFilter("all")
      void persistNow(nextNodes, localThesisRef.current)
    },
    [nodeById, persistNow, tree]
  )

  const handleTitleChange = useCallback(
    (nodeId: string, nextTitle: string) => {
      const nextNodes = localNodesRef.current.map(node => (node.id === nodeId ? { ...node, title: nextTitle } : node))
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      scheduleTextPersist()
    },
    [scheduleTextPersist]
  )

  const handlePromptChange = useCallback(
    (nodeId: string, nextPrompt: string) => {
      const nextNodes = localNodesRef.current.map(node => (node.id === nodeId ? { ...node, prompt: nextPrompt } : node))
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      scheduleTextPersist()
    },
    [scheduleTextPersist]
  )

  const handleThesisChange = useCallback(
    (nextThesis: string) => {
      localThesisRef.current = nextThesis
      setLocalThesis(nextThesis)
      scheduleTextPersist()
    },
    [scheduleTextPersist]
  )

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      // Collect the node and any nested descendants so no orphaned subtrees remain.
      const toRemove = new Set<string>([nodeId])
      let added = true
      while (added) {
        added = false
        for (const candidate of localNodesRef.current) {
          if (candidate.parentId !== null && toRemove.has(candidate.parentId) && !toRemove.has(candidate.id)) {
            toRemove.add(candidate.id)
            added = true
          }
        }
      }

      const nextNodes = normalizeBlueprintTree(localNodesRef.current.filter(node => !toRemove.has(node.id)))
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      void persistNow(nextNodes, localThesisRef.current)
    },
    [persistNow]
  )

  const handleKeepUnlinkedForRegen = useCallback(
    (nodeId: string) => {
      const nextNodes = localNodesRef.current.map(node =>
        node.id === nodeId ? { ...node, status: "empty" as const, anchor: null } : node
      )
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      void persistNow(nextNodes, localThesisRef.current)
    },
    [persistNow]
  )

  const handleIndentNode = useCallback(
    (nodeId: string) => {
      const node = nodeById.get(nodeId)
      if (!node) {
        return
      }
      const siblings = normalizeBlueprintTree(localNodesRef.current).filter(item => item.parentId === node.parentId)
      const idx = siblings.findIndex(item => item.id === nodeId)
      if (idx <= 0) {
        return
      }
      const prevSibling = siblings[idx - 1]
      if (!prevSibling) {
        return
      }
      const nextDepth = getBlueprintNodeDepth(prevSibling.id, nodeById) + 1
      const subtreeHeight = getBlueprintSubtreeHeight(nodeId, childrenById)
      if (nextDepth + subtreeHeight > MAX_BLUEPRINT_DEPTH) {
        return
      }

      const nextNodes = moveBlueprintNodes({
        nodes: localNodesRef.current,
        movedIds: [nodeId],
        targetParentId: prevSibling.id,
      })
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      const parentItem = tree.getItemInstance(prevSibling.id)
      if (parentItem && !parentItem.isExpanded()) {
        parentItem.expand()
      }
      void persistNow(nextNodes, localThesisRef.current)
    },
    [childrenById, nodeById, persistNow, tree]
  )

  const handleOutdentNode = useCallback(
    (nodeId: string) => {
      const node = nodeById.get(nodeId)
      if (!node || node.parentId === null) {
        return
      }
      const parent = nodeById.get(node.parentId)
      const grandParentId = parent?.parentId ?? null
      const grandSiblings = normalizeBlueprintTree(localNodesRef.current).filter(
        item => item.parentId === grandParentId
      )
      const parentIdx = parent ? grandSiblings.findIndex(item => item.id === parent.id) : grandSiblings.length - 1
      const nextNodes = moveBlueprintNodes({
        nodes: localNodesRef.current,
        movedIds: [nodeId],
        targetParentId: grandParentId,
        insertionIndex: parentIdx + 1,
      })
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      void persistNow(nextNodes, localThesisRef.current)
    },
    [nodeById, persistNow]
  )

  const handleSyncOrderToDraft = useCallback(async () => {
    if (pendingTextSaveRef.current) {
      const saved = await persistNow(localNodesRef.current, localThesisRef.current)
      if (!saved) {
        return
      }
    }
    try {
      const result = await onReorderDraft(activeFileHash)
      if (result?.changed) {
        onDraftReordered?.(result.file)
      }
    } catch {
      // Error displayed in the Blueprint error banner.
    }
  }, [activeFileHash, onDraftReordered, onReorderDraft, persistNow])

  const handleResyncFromDraft = useCallback(async () => {
    clearSaveTimer()
    pendingTextSaveRef.current = false
    hasUnsavedTextRef.current = false
    revisionConflictRef.current = null
    setHasUnsavedText(false)
    setLastSaveFailed(false)
    setRevisionConflict(null)
    try {
      await onReconcileArticle({ adoptDraftOrder: true })
    } catch {
      // Error displayed in the Blueprint error banner.
    }
  }, [clearSaveTimer, onReconcileArticle])

  const togglePromptCollapsed = useCallback((nodeId: string) => {
    setCollapsedPrompts(prev => {
      const next = new Set(prev)
      if (next.has(nodeId)) {
        next.delete(nodeId)
      } else {
        next.add(nodeId)
      }
      return next
    })
  }, [])

  const handleToggleCollapseSection = useCallback(
    (nodeId: string, item: ItemInstance<TreeNodeRecord>, hasChildren: boolean) => {
      const isPromptHidden = collapsedPrompts.has(nodeId)
      const areChildrenCollapsed = !hasChildren || !item.isExpanded()
      const isSectionCollapsed = isPromptHidden && areChildrenCollapsed

      if (isSectionCollapsed) {
        setCollapsedPrompts(prev => {
          if (!prev.has(nodeId)) {
            return prev
          }
          const next = new Set(prev)
          next.delete(nodeId)
          return next
        })
        if (hasChildren && !item.isExpanded()) {
          item.expand()
        }
        return
      }

      setCollapsedPrompts(prev => {
        if (prev.has(nodeId)) {
          return prev
        }
        const next = new Set(prev)
        next.add(nodeId)
        return next
      })
      setExpandedProsePreviews(prev => {
        if (!prev.has(nodeId)) {
          return prev
        }
        const next = new Set(prev)
        next.delete(nodeId)
        return next
      })
      if (hasChildren && item.isExpanded()) {
        item.collapse()
      }
    },
    [collapsedPrompts]
  )

  const toggleProsePreview = useCallback((nodeId: string) => {
    setExpandedProsePreviews(prev => {
      const next = new Set(prev)
      if (next.has(nodeId)) {
        next.delete(nodeId)
      } else {
        next.add(nodeId)
      }
      return next
    })
  }, [])

  const handleSelectStatusFilter = useCallback(
    (nextFilter: BlueprintStatusFilter) => {
      if (nextFilter !== "all") {
        // Expand all branches so matching nested subsections are never hidden under a collapsed parent.
        tree.expandAll()
      }
      setStatusFilter(nextFilter)
    },
    [tree]
  )

  // Card-level drag-and-drop initiation with a full-card themed rectangle ghost.
  const handleCardDragStart = useCallback(
    (event: DragEvent<HTMLButtonElement>, node: BlueprintNode, headingLevel: number): void => {
      if (isFilteredRef.current) {
        event.preventDefault()
        return
      }
      event.stopPropagation()

      const cardWidth = cardRefs.current.get(node.id)?.getBoundingClientRect().width ?? 340
      const descendantCount = countBlueprintDescendants(node.id, childrenById)
      cleanupDragGhost()
      const ghost = createBlueprintDragGhost({
        headingLevel,
        title: node.title,
        descendantCount,
        cardWidth,
      })
      document.body.append(ghost)
      dragGhostRef.current = ghost

      event.dataTransfer.effectAllowed = "move"
      event.dataTransfer.setData(DRAG_DATA_MIME, node.id)
      event.dataTransfer.setData("text/plain", node.id)
      event.dataTransfer.setDragImage(ghost, 24, 20)

      // Remove the off-screen ghost node on the next frame after the browser snapshots it.
      window.requestAnimationFrame(() => {
        cleanupDragGhost()
      })

      draggingNodeIdRef.current = node.id
      setDraggingNodeId(node.id)
      setDropIntent(null)
      setIsRootDropOver(false)
    },
    [childrenById, cleanupDragGhost]
  )

  const handleCardDragOver = useCallback((event: DragEvent<HTMLDivElement>, targetNodeId: string): void => {
    if (isFilteredRef.current) {
      return
    }
    const activeDragId = draggingNodeIdRef.current
    if (!activeDragId) {
      return
    }

    const rect = event.currentTarget.getBoundingClientRect()
    const nextIntent = computeBlueprintDropIntent({
      pointerY: event.clientY,
      rectTop: rect.top,
      rectHeight: rect.height,
      draggedNodeId: activeDragId,
      targetNodeId,
      nodes: localNodesRef.current,
    })

    if (!nextIntent) {
      if (dropIntentRef.current?.targetNodeId === targetNodeId) {
        dropIntentRef.current = null
        setDropIntent(null)
      }
      return
    }

    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = "move"
    setIsRootDropOver(false)

    if (!isSameDropIntent(dropIntentRef.current, nextIntent)) {
      dropIntentRef.current = nextIntent
      setDropIntent(nextIntent)
    }
  }, [])

  const handleCardDrop = useCallback(
    async (event: DragEvent<HTMLDivElement>, targetNodeId: string, item: ItemInstance<TreeNodeRecord>) => {
      event.preventDefault()
      event.stopPropagation()

      if (isFilteredRef.current) {
        resetDragState()
        return
      }

      const activeDragId = draggingNodeIdRef.current ?? event.dataTransfer.getData(DRAG_DATA_MIME)
      if (!activeDragId) {
        resetDragState()
        return
      }

      const rect = event.currentTarget.getBoundingClientRect()
      const resolvedIntent =
        dropIntentRef.current?.targetNodeId === targetNodeId
          ? dropIntentRef.current
          : computeBlueprintDropIntent({
              pointerY: event.clientY,
              rectTop: rect.top,
              rectHeight: rect.height,
              draggedNodeId: activeDragId,
              targetNodeId,
              nodes: localNodesRef.current,
            })

      resetDragState()
      if (!resolvedIntent) {
        return
      }

      const result = applyBlueprintDropIntent(localNodesRef.current, activeDragId, resolvedIntent)
      if (resolvedIntent.position === "inside" && !item.isExpanded()) {
        item.expand()
      }
      if (!result.changed) {
        return
      }

      localNodesRef.current = result.nodes
      setLocalNodes(result.nodes)
      await persistNow(result.nodes, localThesisRef.current)
    },
    [persistNow, resetDragState]
  )

  // Root drop zone lets writers drag nested subsections back to top-level H2 cleanly.
  const handleRootDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (isFilteredRef.current) {
      return
    }
    const activeDragId = draggingNodeIdRef.current
    if (!activeDragId || !canDropAtBlueprintRoot(localNodesRef.current, activeDragId)) {
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = "move"
    if (dropIntentRef.current !== null) {
      dropIntentRef.current = null
      setDropIntent(null)
    }
    setIsRootDropOver(true)
  }

  const handleRootDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
    event.preventDefault()
    event.stopPropagation()

    const activeDragId = draggingNodeIdRef.current ?? event.dataTransfer.getData(DRAG_DATA_MIME)
    resetDragState()
    if (isFilteredRef.current || !activeDragId || !canDropAtBlueprintRoot(localNodesRef.current, activeDragId)) {
      return
    }

    const nextNodes = moveBlueprintNodes({
      nodes: localNodesRef.current,
      movedIds: [activeDragId],
      targetParentId: null,
    })
    localNodesRef.current = nextNodes
    setLocalNodes(nextNodes)
    await persistNow(nextNodes, localThesisRef.current)
  }

  const connectorById = useMemo(
    () => (isFiltered ? new Map<string, TreeConnectorGeometry>() : computeTreeConnectors(visibleItems)),
    [isFiltered, visibleItems]
  )

  const sectionByNodeId = useMemo(() => {
    const map = new Map<string, ParsedMarkdownSection>()
    for (const gutterItem of article.sectionGutter) {
      if (gutterItem.sectionIndex !== null) {
        const parsed = article.sections[gutterItem.sectionIndex]
        if (parsed) {
          map.set(gutterItem.nodeId, parsed)
        }
      }
    }
    return map
  }, [article.sectionGutter, article.sections])

  const statusCounts = useMemo(() => {
    const counts: Record<BlueprintStatusFilter, number> = {
      all: localNodes.length,
      empty: 0,
      stale: 0,
      synced: 0,
      unlinked: 0,
      draft: 0,
    }
    for (const node of localNodes) {
      counts[node.status] += 1
    }
    return counts
  }, [localNodes])

  const filterPills = useMemo(() => {
    const base: Array<{ id: BlueprintStatusFilter; label: string; count: number }> = [
      { id: "all", label: "All", count: statusCounts.all },
      { id: "empty", label: "Empty", count: statusCounts.empty },
      { id: "stale", label: "Stale", count: statusCounts.stale },
      { id: "synced", label: "Synced", count: statusCounts.synced },
      { id: "unlinked", label: "Unlinked", count: statusCounts.unlinked },
    ]
    if (statusCounts.draft > 0) {
      base.splice(4, 0, { id: "draft", label: "Draft", count: statusCounts.draft })
    }
    return base
  }, [statusCounts])

  const generatableCount = statusCounts.empty + statusCounts.stale + statusCounts.unlinked
  const linkedSectionCount = article.sectionGutter.filter(item => item.startLine !== null).length
  const canRunAgentActions = isAgentReady && !isAgentBusy
  const agentDisabledReason = !isAgentReady ? "Connect OpenCode in Chat first" : "Wait for the current reply to finish"
  const activeTargetNodeId =
    activeChatTarget?.kind === "node" || activeChatTarget?.kind === "branch" ? activeChatTarget.nodeId : null
  const showOrderSyncAction = !article.orderMatchesDraft && localNodes.length > 0
  const activeFilterMeta = filterPills.find(pill => pill.id === statusFilter) ?? null
  const showRootUnnestZone =
    !isFiltered && draggingNodeId !== null && canDropAtBlueprintRoot(localNodes, draggingNodeId)

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Unified Single-Row Blueprint Toolbar (Authoring Actions Left · Sync + Filter + Tree Utilities Right) */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/60 bg-background px-2.5 py-1.5 @[480px]:gap-2 @[480px]:px-3">
        {/* Left: Primary & Authoring Text+Icon Actions */}
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {onGenerateAll ? (
            <Tooltip
              content={
                !canRunAgentActions
                  ? agentDisabledReason
                  : generatableCount === 0
                    ? "All sections are synced"
                    : `Draft ${generatableCount} pending ${generatableCount === 1 ? "section" : "sections"}`
              }
              side="bottom"
            >
              <Button
                variant={generatableCount > 0 && canRunAgentActions ? "accent" : "ghost"}
                size="sm"
                disabled={!canRunAgentActions || generatableCount === 0}
                onClick={() => void handleTriggerGenerateAll()}
                className="h-7 px-2.5 text-xs font-medium"
              >
                {isAgentBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                <span>Generate all{generatableCount > 0 ? ` (${generatableCount})` : ""}</span>
              </Button>
            </Tooltip>
          ) : null}

          <Button variant="ghost" size="xs" onClick={() => handleAddSection(null)}>
            <Plus className="size-3" />
            <span>Add section</span>
          </Button>

          {/* Secondary AI transition action inline at >= 480px */}
          {onSmoothTransitions ? (
            <div className="hidden items-center @[480px]:flex">
              <Tooltip
                content={
                  !canRunAgentActions
                    ? agentDisabledReason
                    : linkedSectionCount < 2
                      ? "Draft at least two sections first"
                      : "Smooth transitions between sections"
                }
                side="bottom"
              >
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={!canRunAgentActions || linkedSectionCount < 2}
                  onClick={() => void handleTriggerSmoothTransitions()}
                >
                  <Wand2 className="size-3" />
                  <span>Smooth transitions</span>
                </Button>
              </Tooltip>
            </div>
          ) : null}

          {/* Show Sync order to Draft ONLY when Blueprint order diverges from Draft */}
          {showOrderSyncAction ? (
            <Tooltip content="Reorder headings in Markdown to match outline" side="bottom">
              <Button variant="accent" size="xs" disabled={isReordering} onClick={() => void handleSyncOrderToDraft()}>
                {isReordering ? <Loader2 className="size-3 animate-spin" /> : <ArrowDownUp className="size-3" />}
                <span>Sync order to Draft</span>
              </Button>
            </Tooltip>
          ) : null}

          {/* Compact overflow menu for Smooth transitions below 480px */}
          {onSmoothTransitions ? (
            <div className="inline-flex items-center @[480px]:hidden">
              <Menu>
                <Tooltip content="More actions" side="bottom">
                  <MenuTrigger
                    aria-label="More blueprint actions"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-transparent text-muted-foreground/80 transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </MenuTrigger>
                </Tooltip>

                <MenuContent align="start" className="w-52">
                  <MenuItem
                    disabled={!canRunAgentActions || linkedSectionCount < 2}
                    title="Smooth transitions between sections"
                    onClick={() => void handleTriggerSmoothTransitions()}
                  >
                    <span className="flex items-center gap-2">
                      <Wand2 className="size-3.5 text-muted-foreground" />
                      <span>Smooth transitions</span>
                    </span>
                  </MenuItem>
                </MenuContent>
              </Menu>
            </div>
          ) : null}
        </div>

        {/* Right: Sync Status + Re-sync + Compact Filter Popover + Expand/Collapse Icons */}
        <div className="flex shrink-0 items-center gap-1">
          {/* Sync Status Grouped Directly Beside Re-sync */}
          <div className="flex items-center gap-1">
            {revisionConflict ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-medium text-status-warn">
                <AlertTriangle className="size-2.5" />
                <span>Conflict</span>
              </span>
            ) : isSaving ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                <Loader2 className="size-2.5 animate-spin" />
                <span>Saving…</span>
              </span>
            ) : hasUnsavedText ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-status-warn">
                <span className="size-1.5 rounded-full bg-status-warn" />
                <span>Unsaved</span>
              </span>
            ) : showOrderSyncAction ? (
              <span className="hidden items-center gap-1 font-mono text-[10px] text-accent-warm @[480px]:inline-flex">
                <span className="size-1.5 rounded-full bg-accent-warm" />
                <span>Order changed</span>
              </span>
            ) : (
              <span className="hidden items-center gap-1 font-mono text-[10px] text-status-ok/90 @[480px]:inline-flex">
                <span className="size-1.5 rounded-full bg-status-ok" />
                <span>Synced</span>
              </span>
            )}

            <Tooltip content="Reload outline from Draft" side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Re-sync from Draft"
                disabled={isReconciling}
                onClick={() => void handleResyncFromDraft()}
              >
                <RefreshCw className={cn("size-3.5", isReconciling && "animate-spin")} />
              </Button>
            </Tooltip>
          </div>

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border/60" />

          {/* Active Filter Quick-Clear Pill (only visible when filtered) */}
          {isFiltered && activeFilterMeta ? (
            <button
              type="button"
              onClick={() => handleSelectStatusFilter("all")}
              title="Clear filter"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-accent-warm/40 bg-accent-warm-soft px-2 font-mono text-[10px] font-medium text-accent-warm transition-colors hover:bg-accent-warm/20"
            >
              <span>
                {activeFilterMeta.label} ({visibleItems.length})
              </span>
              <X className="size-2.5" />
            </button>
          ) : null}

          {/* Compact Filter Icon Button + Dropdown Popover */}
          {localNodes.length > 0 ? (
            <Menu>
              <Tooltip
                content={
                  isFiltered && activeFilterMeta
                    ? `Filtered: ${activeFilterMeta.label} (${visibleItems.length}/${localNodes.length})`
                    : "Filter by status"
                }
                side="bottom"
              >
                <MenuTrigger
                  aria-label="Filter blueprint sections by status"
                  className={cn(
                    "relative inline-flex size-6 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    isFiltered
                      ? "bg-accent-warm-soft text-accent-warm hover:bg-accent-warm/20"
                      : "text-muted-foreground/85 hover:bg-surface-hover/80 hover:text-foreground"
                  )}
                >
                  <Filter className="size-3.5" />
                  {isFiltered ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-accent-warm"
                    />
                  ) : null}
                </MenuTrigger>
              </Tooltip>

              <MenuContent align="end" className="w-48">
                <MenuGroup>
                  <MenuGroupLabel>Filter by status</MenuGroupLabel>
                  {filterPills.map(pill => {
                    const isSelected = statusFilter === pill.id
                    return (
                      <MenuItem key={pill.id} onClick={() => handleSelectStatusFilter(pill.id)}>
                        <span className="flex items-center gap-2">
                          <Check className={cn("size-3 text-accent-warm", !isSelected && "opacity-0")} />
                          <span className={cn(isSelected && "font-medium text-foreground")}>{pill.label}</span>
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground tabular-nums">{pill.count}</span>
                      </MenuItem>
                    )
                  })}
                </MenuGroup>
                {isFiltered ? (
                  <>
                    <MenuSeparator />
                    <MenuItem onClick={() => handleSelectStatusFilter("all")}>
                      <span className="flex items-center gap-2 text-accent-warm">
                        <X className="size-3" />
                        <span>Clear filter</span>
                      </span>
                    </MenuItem>
                  </>
                ) : null}
              </MenuContent>
            </Menu>
          ) : null}

          <div className="flex items-center gap-0.5">
            <Tooltip content="Expand all sections" side="bottom">
              <Button variant="ghost" size="icon-sm" aria-label="Expand all sections" onClick={() => tree.expandAll()}>
                <ChevronsUpDown className="size-3.5" />
              </Button>
            </Tooltip>
            <Tooltip content="Collapse all sections" side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Collapse all sections"
                disabled={isFiltered}
                onClick={() => tree.collapseAll()}
              >
                <ChevronsDownUp className="size-3.5" />
              </Button>
            </Tooltip>
          </div>
        </div>
      </div>

      {/* Concurrent Blueprint Revision Conflict Banner */}
      {revisionConflict ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-accent-warm-soft px-4 py-2 text-xs text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-status-warn" />
            <span className="leading-snug">{revisionConflict}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="secondary" size="xs" onClick={handleReloadLatestBlueprint}>
              <RefreshCw className="size-3" />
              <span>Reload latest</span>
            </Button>
            <Button variant="accent" size="xs" disabled={isSaving} onClick={handleOverwriteBlueprintConflict}>
              <span>Keep my edits</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Error Banner */}
      {error && !revisionConflict ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive"
        >
          <span className="truncate">{error}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            {lastSaveFailed || hasUnsavedText ? (
              <Button
                variant="outline"
                size="xs"
                disabled={isSaving}
                onClick={() => void persistNow(localNodesRef.current, localThesisRef.current)}
              >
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

      {/* Scrollable Blueprint Canvas (Tier 2 primary canvas + Tier 3 elevated cards) */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-3 py-3.5 @[480px]:gap-4 @[480px]:px-5 @[480px]:py-5">
          {/* Article Title & Thesis Card */}
          <div className="elevation-card rounded-md border border-border/55 bg-surface px-3.5 py-3 transition-colors focus-within:border-border-strong">
            <div className="mb-2 flex items-center justify-between gap-2">
              <label
                htmlFor="blueprint-thesis-input"
                className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-foreground-subtle/75"
              >
                Thesis
              </label>
              {article.articleTitle ? (
                <span className="truncate font-serif text-xs text-muted-foreground" title={article.articleTitle}>
                  # {article.articleTitle}
                </span>
              ) : null}
            </div>
            <AutoGrowTextarea
              id="blueprint-thesis-input"
              minRows={2}
              value={localThesis}
              onChange={event => handleThesisChange(event.target.value)}
              onBlur={flushTextPersist}
              placeholder="Main idea, audience, or angle..."
              className="min-h-[2.25rem] text-xs leading-relaxed text-foreground placeholder:text-foreground-subtle/50"
            />
          </div>

          {/* Pending Order Sync Callout */}
          {!article.orderMatchesDraft && localNodes.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-accent-warm/35 bg-accent-warm-soft px-3.5 py-2 text-xs shadow-xs">
              <span className="text-foreground">
                Outline order differs from <code className="font-mono text-[11px]">{article.sidecar.filePath}</code>.
                Sync to reorder headings without changing text.
              </span>
              <Button variant="accent" size="xs" disabled={isReordering} onClick={() => void handleSyncOrderToDraft()}>
                {isReordering ? <Loader2 className="size-3 animate-spin" /> : <ArrowDownUp className="size-3" />}
                <span>Sync order to Draft</span>
              </Button>
            </div>
          ) : null}

          {/* Headless Tree Container */}
          <div
            {...tree.getContainerProps("Blueprint sections")}
            className="relative flex flex-col gap-2.5 pb-6 focus:outline-none"
          >
            {localNodes.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/75 bg-surface/40 px-6 py-10 text-center">
                <p className="text-xs font-medium text-foreground-muted">No sections yet</p>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-foreground-subtle/65">
                  Add a section below, or write{" "}
                  <code className="rounded bg-muted/70 px-1 py-0.5 font-mono text-[11px] text-foreground-muted">
                    ##
                  </code>{" "}
                  headings in Draft.
                </p>
                <div className="mt-4 flex items-center justify-center gap-2">
                  <Button variant="default" size="sm" onClick={() => handleAddSection(null)}>
                    <Plus className="size-3.5" />
                    <span>Add section</span>
                  </Button>
                </div>
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/75 bg-surface/40 px-6 py-8 text-center">
                <p className="text-xs font-medium text-foreground-muted">No {statusFilter} sections</p>
                <p className="mt-1 text-[11px] text-foreground-subtle/65">
                  Clear the filter to show all {localNodes.length} {localNodes.length === 1 ? "section" : "sections"}.
                </p>
                <div className="mt-3 flex items-center justify-center">
                  <Button variant="secondary" size="xs" onClick={() => handleSelectStatusFilter("all")}>
                    <X className="size-3" />
                    <span>Clear filter</span>
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {visibleItems.map(item => {
                  const record = item.getItemData()
                  const node = record.node
                  if (!node) {
                    return null
                  }

                  const level = item.getItemMeta().level
                  const headingLevel = Math.min(6, level + 2)
                  const hasChildren = record.childrenIds.length > 0
                  const isExpanded = item.isExpanded()
                  const isPromptCollapsed = collapsedPrompts.has(node.id)
                  const isProsePreviewOpen = expandedProsePreviews.has(node.id)
                  const statusMeta = STATUS_STYLE[node.status]
                  const gutterItem = gutterByNodeId.get(node.id) ?? null
                  const parsedSection = sectionByNodeId.get(node.id) ?? null
                  const sectionBody = parsedSection?.body.trim() ?? ""
                  const sectionWordCount = countWords(sectionBody)
                  const hasDraftedProse = sectionBody.length > 0
                  const pendingProposal = pendingProposalByNodeId.get(node.id) ?? null
                  const hasPendingDiff = Boolean(pendingProposal)
                  const isLinkedToDraft = gutterItem?.startLine !== null && gutterItem?.startLine !== undefined
                  const isActiveChatTarget = activeTargetNodeId === node.id
                  const isTransientJump = Boolean(
                    focusedNodeId && focusedNodeId === node.id && clearedJumpNodeId !== node.id
                  )
                  const isBeingDragged =
                    draggingNodeId !== null &&
                    (draggingNodeId === node.id || isBlueprintDescendant(node.id, draggingNodeId, nodeById))
                  const isDropBefore =
                    !isFiltered && dropIntent?.targetNodeId === node.id && dropIntent.position === "before"
                  const isDropAfter =
                    !isFiltered && dropIntent?.targetNodeId === node.id && dropIntent.position === "after"
                  const isDropInside =
                    !isFiltered && dropIntent?.targetNodeId === node.id && dropIntent.position === "inside"
                  const itemProps = item.getProps()
                  const canAddChild = level < MAX_BLUEPRINT_DEPTH
                  const canOutdent = !isFiltered && node.parentId !== null
                  const canIndent =
                    !isFiltered &&
                    item.getItemMeta().posInSet > 0 &&
                    level + getBlueprintSubtreeHeight(node.id, childrenById) < MAX_BLUEPRINT_DEPTH
                  const connector = connectorById.get(node.id)
                  const parentNode = node.parentId ? (nodeById.get(node.parentId) ?? null) : null

                  return (
                    <div
                      key={item.getKey()}
                      {...itemProps}
                      ref={el => {
                        itemProps.ref?.(el)
                        if (el) {
                          cardRefs.current.set(node.id, el)
                        } else {
                          cardRefs.current.delete(node.id)
                        }
                      }}
                      onClick={event => {
                        itemProps.onClick?.(event)
                        onToggleChatTargetNode?.(node)
                      }}
                      onDragOver={event => handleCardDragOver(event, node.id)}
                      onDragLeave={event => {
                        // Clear indicator only when leaving the card bounds, not moving across inner children.
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                          if (dropIntentRef.current?.targetNodeId === node.id) {
                            dropIntentRef.current = null
                            setDropIntent(null)
                          }
                        }
                      }}
                      onDrop={event => void handleCardDrop(event, node.id, item)}
                      style={{ marginLeft: isFiltered ? "0px" : `${level * TREE_INDENT_PX}px` }}
                      className={cn(
                        "group relative rounded-md border bg-surface transition-[border-color,background-color,box-shadow,transform,opacity] duration-150 outline-none focus-visible:ring-1 focus-visible:ring-ring/60",
                        isDropInside
                          ? "border-accent-warm bg-accent-warm-soft/55 ring-2 ring-accent-warm/50 shadow-sm"
                          : isActiveChatTarget
                            ? "elevation-active border-accent-warm bg-accent-warm/[0.06] ring-1 ring-accent-warm/35"
                            : hasPendingDiff
                              ? "elevation-card border-status-warn/55 bg-status-warn/[0.03] ring-1 ring-status-warn/20"
                              : "elevation-card border-border/55 hover:border-border-strong",
                        isTransientJump && !isActiveChatTarget && !isDropInside && "ring-1 ring-accent-warm/50",
                        isBeingDragged && "scale-[0.99] opacity-40"
                      )}
                    >
                      {/* Crisp Top Insertion Bar + Leading Dot */}
                      {isDropBefore ? (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute -top-[6px] right-0 left-0 z-20 flex items-center"
                        >
                          <span className="size-2 shrink-0 rounded-full bg-accent-warm ring-2 ring-background" />
                          <span className="h-[2px] flex-1 rounded-full bg-accent-warm" />
                        </div>
                      ) : null}

                      {/* Crisp Bottom Insertion Bar + Leading Dot */}
                      {isDropAfter ? (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute right-0 -bottom-[6px] left-0 z-20 flex items-center"
                        >
                          <span className="size-2 shrink-0 rounded-full bg-accent-warm ring-2 ring-background" />
                          <span className="h-[2px] flex-1 rounded-full bg-accent-warm" />
                        </div>
                      ) : null}

                      {/* Nest-Inside Drop Hint Pill */}
                      {isDropInside ? (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute top-2 right-2.5 z-20 inline-flex items-center gap-1 rounded-full border border-accent-warm/50 bg-surface px-2 py-0.5 font-mono text-[10px] font-medium text-accent-warm shadow-xs"
                        >
                          <CornerDownRight className="size-2.5 shrink-0" />
                          <span className="max-w-44 truncate">Nest inside {node.title || "Untitled section"}</span>
                        </div>
                      ) : null}

                      {/* Visual Nesting Tree Connector Lines (`A -> (B, C)`) */}
                      {!isFiltered && level > 0 && connector ? (
                        <>
                          {connector.continuingDepths.map(ancestorDepth => (
                            <span
                              key={`rail-${ancestorDepth}`}
                              aria-hidden="true"
                              style={{
                                left: `${-((level - ancestorDepth) * TREE_INDENT_PX - TREE_RAIL_OFFSET_PX)}px`,
                              }}
                              className="pointer-events-none absolute -top-3 bottom-[-1px] w-px bg-border-strong/60"
                            />
                          ))}
                          {connector.isLastSibling ? (
                            <span
                              aria-hidden="true"
                              style={{
                                left: `${-(TREE_INDENT_PX - TREE_RAIL_OFFSET_PX)}px`,
                                width: `${TREE_INDENT_PX - TREE_RAIL_OFFSET_PX}px`,
                              }}
                              className="pointer-events-none absolute -top-3 h-[31px] rounded-bl-md border-b border-l border-border-strong/75"
                            />
                          ) : (
                            <>
                              <span
                                aria-hidden="true"
                                style={{
                                  left: `${-(TREE_INDENT_PX - TREE_RAIL_OFFSET_PX)}px`,
                                }}
                                className="pointer-events-none absolute -top-3 bottom-[-1px] w-px bg-border-strong/75"
                              />
                              <span
                                aria-hidden="true"
                                style={{
                                  left: `${-(TREE_INDENT_PX - TREE_RAIL_OFFSET_PX)}px`,
                                  width: `${TREE_INDENT_PX - TREE_RAIL_OFFSET_PX}px`,
                                }}
                                className="pointer-events-none absolute top-[9px] h-[10px] rounded-bl-md border-b border-l border-border-strong/75"
                              />
                            </>
                          )}
                        </>
                      ) : null}

                      {/* Filtered Parent Context Breadcrumb */}
                      {isFiltered && parentNode ? (
                        <div className="flex items-center gap-1 border-b border-border/50 bg-panel/45 px-3 py-1 font-mono text-[10px] text-muted-foreground">
                          <CornerDownRight className="size-2.5 shrink-0 text-accent-warm" />
                          <span className="truncate">Under: {parentNode.title || "Untitled section"}</span>
                        </div>
                      ) : null}

                      {/* Card Header: 2 clean rows below 480px container width, single row at >= 480px */}
                      <div className="flex flex-col gap-1.5 px-2.5 py-2 @[480px]:flex-row @[480px]:items-center">
                        {/* Row 1: drag handle, collapse toggle (if parent), target circle, heading level, title input, Diff chip, status pill */}
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          {/* Dedicated Drag Handle with full-card ghost + double-click collapse/expand */}
                          <button
                            type="button"
                            draggable={!isFiltered}
                            onDragStart={event => handleCardDragStart(event, node, headingLevel)}
                            onDragEnd={resetDragState}
                            onDoubleClick={event => {
                              event.stopPropagation()
                              handleToggleCollapseSection(node.id, item, hasChildren)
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

                          {/* Children Expand/Collapse Toggle (shown on parent cards with nested subsections) */}
                          {hasChildren && !isFiltered ? (
                            <button
                              type="button"
                              aria-label={
                                isExpanded ? `Collapse children of ${node.title}` : `Expand children of ${node.title}`
                              }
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
                              {isExpanded ? (
                                <ChevronDown className="size-3.5" />
                              ) : (
                                <ChevronRight className="size-3.5" />
                              )}
                            </button>
                          ) : null}

                          {/* Interactive Chat Target Circle (present on every card between drag/chevron and heading pill) */}
                          <Tooltip
                            content={
                              isActiveChatTarget ? "Targeted in chat — click to clear" : "Target section in chat"
                            }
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

                          {/* Heading Level Pill */}
                          <span className="shrink-0 rounded border border-border/60 bg-muted/75 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted-foreground">
                            H{headingLevel}
                          </span>

                          {/* Editable Section Title */}
                          <input
                            ref={el => {
                              if (el) {
                                titleInputRefs.current.set(node.id, el)
                                if (pendingFocusTitleIdRef.current === node.id) {
                                  pendingFocusTitleIdRef.current = null
                                  el.scrollIntoView({ behavior: "smooth", block: "nearest" })
                                  el.focus()
                                  el.select()
                                }
                              } else {
                                titleInputRefs.current.delete(node.id)
                              }
                            }}
                            type="text"
                            value={node.title}
                            onChange={event => handleTitleChange(node.id, event.target.value)}
                            onBlur={flushTextPersist}
                            onClick={event => event.stopPropagation()}
                            onKeyDown={event => {
                              // Keep tree arrow/backspace hotkeys from hijacking text editing inside the input.
                              event.stopPropagation()
                              if (event.key === "Enter") {
                                event.currentTarget.blur()
                              }
                            }}
                            aria-label={`Section title for ${node.title || "untitled section"}`}
                            placeholder="Section title..."
                            className="min-w-0 flex-1 rounded bg-transparent px-1.5 py-0.5 text-sm font-medium text-foreground placeholder:text-foreground-subtle/50 hover:bg-background/50 focus:bg-background focus:ring-1 focus:ring-ring focus:outline-none"
                          />

                          {/* Pending Proposal Diff Chip */}
                          {pendingProposal && onReviewProposal ? (
                            <Tooltip content="Review pending diff" side="top">
                              <button
                                type="button"
                                onClick={event => {
                                  event.stopPropagation()
                                  onReviewProposal(pendingProposal.id)
                                }}
                                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-status-warn/45 bg-status-warn/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-status-warn transition-colors hover:bg-status-warn/20"
                              >
                                <FileDiff className="size-2.5" />
                                <span>Diff</span>
                              </button>
                            </Tooltip>
                          ) : null}

                          {/* Status Badge */}
                          <Badge
                            variant="outline"
                            title={statusMeta.title}
                            className={cn("shrink-0 whitespace-nowrap font-mono text-[10px]", statusMeta.className)}
                          >
                            {statusMeta.label}
                          </Badge>
                        </div>

                        {/* Row 2 on narrow (<480px): wrapped compact action strip; inline right on wide (>=480px) */}
                        <div
                          className="flex flex-wrap items-center gap-0.5 border-t border-border/40 pt-1.5 @[480px]:shrink-0 @[480px]:flex-nowrap @[480px]:border-t-0 @[480px]:pt-0"
                          onClick={event => event.stopPropagation()}
                        >
                          {onGenerateSection ? (
                            <Tooltip
                              content={canRunAgentActions ? `Draft "${node.title || "section"}"` : agentDisabledReason}
                              side="top"
                            >
                              <button
                                type="button"
                                disabled={!canRunAgentActions}
                                aria-label={`Generate section ${node.title}`}
                                onClick={() => void handleTriggerGenerateSection(node.id, headingLevel)}
                                className="rounded p-1 text-accent-warm transition-colors hover:bg-accent-warm-soft disabled:pointer-events-none disabled:opacity-40"
                              >
                                <Sparkles className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          {hasChildren && onGenerateBranch ? (
                            <Tooltip
                              content={
                                canRunAgentActions ? `Draft "${node.title}" and subsections` : agentDisabledReason
                              }
                              side="top"
                            >
                              <button
                                type="button"
                                disabled={!canRunAgentActions}
                                aria-label={`Generate branch ${node.title}`}
                                onClick={() => void handleTriggerGenerateBranch(node.id)}
                                className="rounded p-1 text-accent-warm transition-colors hover:bg-accent-warm-soft disabled:pointer-events-none disabled:opacity-40"
                              >
                                <Layers className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          {onTargetNodeInChat ? (
                            <Tooltip
                              content={isActiveChatTarget ? "Clear chat target" : "Chat about section"}
                              side="top"
                            >
                              <button
                                type="button"
                                aria-label={
                                  isActiveChatTarget
                                    ? `Clear ${node.title} as Chat target`
                                    : `Target ${node.title} in Chat`
                                }
                                aria-pressed={isActiveChatTarget}
                                onClick={() => onTargetNodeInChat(node)}
                                className={cn(
                                  "rounded p-1 transition-colors",
                                  isActiveChatTarget
                                    ? "bg-accent-warm-soft text-accent-warm hover:bg-accent-warm/20"
                                    : "text-muted-foreground/80 hover:bg-surface-hover hover:text-foreground"
                                )}
                              >
                                <MessageSquarePlus className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          <Tooltip content={isPromptCollapsed ? "Show notes" : "Hide notes"} side="top">
                            <button
                              type="button"
                              aria-label={isPromptCollapsed ? "Show prompt" : "Hide prompt"}
                              onClick={() => togglePromptCollapsed(node.id)}
                              className={cn(
                                "rounded p-1 text-muted-foreground/80 transition-colors hover:bg-surface-hover hover:text-foreground",
                                !isPromptCollapsed && node.prompt.trim().length > 0 && "text-accent-warm"
                              )}
                            >
                              <MessageSquareText className="size-3.5" />
                            </button>
                          </Tooltip>

                          {isLinkedToDraft && gutterItem ? (
                            <Tooltip content={`Go to line ${gutterItem.startLine}`} side="top">
                              <button
                                type="button"
                                aria-label={`Jump to Draft section ${node.title}`}
                                onClick={() => onJumpToDraftSection(gutterItem)}
                                className="rounded p-1 text-muted-foreground/80 transition-colors hover:bg-surface-hover hover:text-accent-warm"
                              >
                                <ArrowUpRight className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          {canAddChild ? (
                            <Tooltip content={`Add H${Math.min(6, headingLevel + 1)} subsection`} side="top">
                              <button
                                type="button"
                                aria-label={`Add child section under ${node.title}`}
                                onClick={() => handleAddSection(node.id)}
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
                                onClick={() => handleOutdentNode(node.id)}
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
                                onClick={() => handleIndentNode(node.id)}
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
                              onClick={() => handleDeleteNode(node.id)}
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
                          className="flex flex-wrap items-center justify-between gap-2 border-t border-destructive/25 bg-destructive/8 px-3 py-1.5 text-[11px]"
                        >
                          <span className="flex items-center gap-1.5 text-destructive">
                            <AlertTriangle className="size-3.5 shrink-0" />
                            <span>Heading missing from file. Notes kept.</span>
                          </span>
                          <div className="flex items-center gap-1">
                            {onGenerateSection ? (
                              <Button
                                variant="accent"
                                size="xs"
                                disabled={!canRunAgentActions}
                                onClick={() => void handleTriggerGenerateSection(node.id, headingLevel)}
                              >
                                <Sparkles className="size-3" />
                                <span>Regenerate</span>
                              </Button>
                            ) : null}
                            <Button variant="secondary" size="xs" onClick={() => handleKeepUnlinkedForRegen(node.id)}>
                              <RotateCcw className="size-3" />
                              <span>Keep for regen</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => handleDeleteNode(node.id)}
                              className="text-destructive hover:bg-destructive/15 hover:text-destructive"
                            >
                              <Trash2 className="size-3" />
                              <span>Remove</span>
                            </Button>
                          </div>
                        </div>
                      ) : null}

                      {/* Flush Native-Feeling Auto-Growing Writing Prompt */}
                      {!isPromptCollapsed ? (
                        <div
                          onClick={event => event.stopPropagation()}
                          className="border-t border-border/40 px-3.5 py-2.5"
                        >
                          <AutoGrowTextarea
                            minRows={1}
                            value={node.prompt}
                            onChange={event => handlePromptChange(node.id, event.target.value)}
                            onBlur={flushTextPersist}
                            onKeyDown={event => {
                              // Keep tree keyboard navigation from intercepting editing inside the prompt textarea.
                              event.stopPropagation()
                            }}
                            aria-label={`Writing prompt for ${node.title}`}
                            placeholder="Notes or instructions for this section..."
                            className="min-h-[1.75rem] text-xs leading-relaxed text-foreground/90 placeholder:text-foreground-subtle/50"
                          />
                        </div>
                      ) : null}

                      {/* Expandable Read-Only Draft Prose Preview */}
                      {isProsePreviewOpen && hasDraftedProse ? (
                        <div
                          onClick={event => event.stopPropagation()}
                          className="border-t border-border/45 bg-panel/35 px-3.5 py-2"
                        >
                          <div className="mb-1 font-mono text-[10px] text-foreground-subtle/70">Draft preview</div>
                          <div className="loreloom-chat-md max-h-28 overflow-y-auto rounded border border-border/50 bg-background/65 px-2.5 py-2 text-xs leading-relaxed text-foreground/90">
                            <SafeMarkdown>{sectionBody}</SafeMarkdown>
                          </div>
                        </div>
                      ) : null}

                      {/* Card Metadata Footer: Per-Section Word Count, Prose Preview Toggle & Draft Link */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/40 bg-panel/25 px-3 py-1.5 text-[10px] text-foreground-subtle/65">
                        <span className="inline-flex items-center gap-1.5 font-mono">
                          <FileText className="size-2.5 shrink-0" />
                          <span>
                            {sectionWordCount} {sectionWordCount === 1 ? "word" : "words"}
                          </span>
                          <span className="opacity-50">·</span>
                          <span>
                            {isLinkedToDraft && gutterItem
                              ? `Lines ${gutterItem.startLine}–${gutterItem.endLine}`
                              : node.status === "unlinked"
                                ? "Missing from Draft"
                                : "Not drafted yet"}
                          </span>
                        </span>

                        <div className="flex items-center gap-2.5" onClick={event => event.stopPropagation()}>
                          {hasDraftedProse ? (
                            <button
                              type="button"
                              aria-expanded={isProsePreviewOpen}
                              onClick={() => toggleProsePreview(node.id)}
                              className={cn(
                                "inline-flex items-center gap-1 transition-colors",
                                isProsePreviewOpen ? "text-accent-warm" : "text-muted-foreground hover:text-foreground"
                              )}
                            >
                              {isProsePreviewOpen ? <EyeOff className="size-2.5" /> : <Eye className="size-2.5" />}
                              <span>{isProsePreviewOpen ? "Hide prose" : "Preview prose"}</span>
                            </button>
                          ) : null}

                          {isLinkedToDraft && gutterItem ? (
                            <button
                              type="button"
                              onClick={() => onJumpToDraftSection(gutterItem)}
                              className="inline-flex items-center gap-0.5 text-muted-foreground transition-colors hover:text-accent-warm"
                            >
                              <span>Open in Draft</span>
                              <ArrowUpRight className="size-2.5" />
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  )
                })}

                {/* Root Drop Zone to Unnest Subsections back to Top-Level H2 (appears while dragging a nested node) */}
                {showRootUnnestZone ? (
                  <div
                    onDragOver={handleRootDragOver}
                    onDragLeave={() => setIsRootDropOver(false)}
                    onDrop={event => void handleRootDrop(event)}
                    className={cn(
                      "flex min-h-9 items-center justify-center rounded-md border border-dashed px-3 text-[11px] transition-colors",
                      isRootDropOver
                        ? "border-accent-warm bg-accent-warm-soft/65 font-medium text-accent-warm"
                        : "border-border/70 bg-panel/30 text-foreground-subtle/70"
                    )}
                  >
                    Drop here to make top-level (H2)
                  </div>
                ) : null}

                {/* Ghost "Add section" Card at the End of Blueprint */}
                <button
                  type="button"
                  onClick={() => handleAddSection(null)}
                  className="group/add mt-0.5 flex w-full items-center gap-2 rounded-md border border-dashed border-border/60 bg-transparent px-3.5 py-2.5 text-left transition-colors hover:border-accent-warm/60 hover:bg-surface-hover/50 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <Plus className="size-3.5 text-foreground-subtle/55 transition-colors group-hover/add:text-accent-warm" />
                  <span className="text-xs text-foreground-subtle/65 transition-colors group-hover/add:text-foreground">
                    Add section
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
