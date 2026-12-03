import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { DragEvent } from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {
  dragAndDropFeature,
  expandAllFeature,
  hotkeysCoreFeature,
  isOrderedDragTarget,
  selectionFeature,
  syncDataLoaderFeature,
} from "@headless-tree/core"
import type { DragTarget, ItemInstance } from "@headless-tree/core"
import { useTree } from "@headless-tree/react"
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpRight,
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
  EditProposal,
  NodeStatus,
  ParsedMarkdownSection,
  SectionGutterItem,
} from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

const ROOT_ITEM_ID = "__blueprint_root__"
// Depth 0 maps to H2; depth 4 maps to H6.
const MAX_TREE_DEPTH = 4
const TREE_INDENT_PX = 24
const TREE_RAIL_OFFSET_PX = 10
const TEXT_SAVE_DEBOUNCE_MS = 550

type BlueprintStatusFilter = "all" | "empty" | "stale" | "synced" | "unlinked" | "draft"

export interface BlueprintGenerationNode {
  node: BlueprintNode
  headingLevel: number
}

export interface BlueprintTreeProps {
  article: ArticleSidecarResponse
  activeFileHash: string
  isSaving: boolean
  isReordering: boolean
  isReconciling: boolean
  error: string | null
  focusedNodeId?: string | null
  pendingProposals?: EditProposal[]
  isAgentReady?: boolean
  isAgentBusy?: boolean
  onClearError: () => void
  onUpdateBlueprint: (nodes: BlueprintNode[], thesis?: string) => Promise<ArticleSidecarResponse | null>
  onReorderDraft: (expectedHash?: string) => Promise<ReorderDraftResponse | null>
  onReconcileArticle: (options?: { adoptDraftOrder?: boolean }) => Promise<ArticleSidecarResponse | null>
  onDraftReordered: (file: WorkspaceFileResponse) => void
  onJumpToDraftSection: (item: SectionGutterItem) => void
  onTargetNodeInChat?: (node: BlueprintNode) => void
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
    title: "Synced with Markdown section",
  },
  draft: {
    label: "draft",
    className: "border-border bg-surface text-foreground",
    title: "Draft prose in progress",
  },
  empty: {
    label: "empty",
    className: "border-border/80 bg-muted text-muted-foreground",
    title: "Planned section with no prose yet",
  },
  stale: {
    label: "stale",
    className: "border-status-warn/40 bg-accent-warm-soft text-accent-warm",
    title: "Prompt changed after last Markdown sync",
  },
  unlinked: {
    label: "unlinked",
    className: "border-destructive/40 bg-destructive/10 text-destructive",
    title: "Heading missing from Markdown — prompt preserved",
  },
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
  const validIds = new Set(nodes.map(node => node.id))
  const byParent = new Map<string | null, BlueprintNode[]>()

  for (const node of nodes) {
    const parentId = node.parentId !== null && validIds.has(node.parentId) ? node.parentId : null
    const list = byParent.get(parentId) ?? []
    list.push(node)
    byParent.set(parentId, list)
  }

  for (const list of byParent.values()) {
    list.sort((a, b) => a.order - b.order)
  }

  const map = new Map<string, TreeNodeRecord>()
  map.set(ROOT_ITEM_ID, {
    id: ROOT_ITEM_ID,
    node: null,
    childrenIds: (byParent.get(null) ?? []).map(node => node.id),
  })

  for (const node of nodes) {
    map.set(node.id, {
      id: node.id,
      node,
      childrenIds: (byParent.get(node.id) ?? []).map(child => child.id),
    })
  }

  return map
}

function normalizeBlueprintTree(nodes: readonly BlueprintNode[]): BlueprintNode[] {
  const validIds = new Set(nodes.map(node => node.id))
  const byParent = new Map<string | null, BlueprintNode[]>()

  for (const node of nodes) {
    const parentId = node.parentId !== null && validIds.has(node.parentId) ? node.parentId : null
    const list = byParent.get(parentId) ?? []
    list.push(node)
    byParent.set(parentId, list)
  }

  for (const list of byParent.values()) {
    list.sort((a, b) => a.order - b.order)
  }

  const result: BlueprintNode[] = []
  const visited = new Set<string>()

  const visit = (parentId: string | null): void => {
    const siblings = byParent.get(parentId) ?? []
    siblings.forEach((node, index) => {
      if (visited.has(node.id)) {
        return
      }
      visited.add(node.id)
      result.push({
        ...node,
        parentId,
        order: index,
      })
      visit(node.id)
    })
  }

  visit(null)
  return result
}

function isDescendant(
  candidateId: string | null,
  ancestorId: string,
  byId: ReadonlyMap<string, BlueprintNode>
): boolean {
  let cursor = candidateId
  const seen = new Set<string>()
  while (cursor !== null) {
    if (cursor === ancestorId) {
      return true
    }
    if (seen.has(cursor)) {
      break
    }
    seen.add(cursor)
    cursor = byId.get(cursor)?.parentId ?? null
  }
  return false
}

function getNodeDepth(nodeId: string | null, byId: ReadonlyMap<string, BlueprintNode>): number {
  if (nodeId === null) {
    return -1
  }
  let depth = 0
  let cursor = byId.get(nodeId)?.parentId ?? null
  const seen = new Set<string>([nodeId])
  while (cursor !== null && byId.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor)
    depth += 1
    cursor = byId.get(cursor)?.parentId ?? null
  }
  return depth
}

function getSubtreeHeight(nodeId: string, indexMap: ReadonlyMap<string, TreeNodeRecord>): number {
  const children = indexMap.get(nodeId)?.childrenIds ?? []
  if (children.length === 0) {
    return 0
  }
  let maxChildHeight = 0
  for (const childId of children) {
    maxChildHeight = Math.max(maxChildHeight, 1 + getSubtreeHeight(childId, indexMap))
  }
  return maxChildHeight
}

function moveNodesInTree(params: {
  nodes: readonly BlueprintNode[]
  movedIds: readonly string[]
  targetParentId: string | null
  insertionIndex?: number
}): BlueprintNode[] {
  const { nodes, movedIds, targetParentId, insertionIndex } = params
  const movedSet = new Set(movedIds)
  const byId = new Map(nodes.map(node => [node.id, node]))

  const orderedMoved = movedIds.map(id => byId.get(id)).filter((node): node is BlueprintNode => node !== undefined)

  if (orderedMoved.length === 0) {
    return [...nodes]
  }

  // Group all remaining (unmoved) siblings by parentId in current order.
  const siblingsByParent = new Map<string | null, BlueprintNode[]>()
  for (const node of normalizeBlueprintTree(nodes)) {
    if (movedSet.has(node.id)) {
      continue
    }
    const list = siblingsByParent.get(node.parentId) ?? []
    list.push(node)
    siblingsByParent.set(node.parentId, list)
  }

  const targetSiblings = [...(siblingsByParent.get(targetParentId) ?? [])]

  // When reordering within the same parent, adjust insertionIndex for items removed before it.
  let adjustedIndex = insertionIndex === undefined ? targetSiblings.length : insertionIndex
  if (insertionIndex !== undefined) {
    const originalTargetSiblings = normalizeBlueprintTree(nodes).filter(node => node.parentId === targetParentId)
    let removedBefore = 0
    for (let idx = 0; idx < Math.min(insertionIndex, originalTargetSiblings.length); idx += 1) {
      const sibling = originalTargetSiblings[idx]
      if (sibling && movedSet.has(sibling.id)) {
        removedBefore += 1
      }
    }
    adjustedIndex = Math.max(0, Math.min(targetSiblings.length, insertionIndex - removedBefore))
  }

  const reparentedMoved = orderedMoved.map(node => ({
    ...node,
    parentId: targetParentId,
  }))
  targetSiblings.splice(adjustedIndex, 0, ...reparentedMoved)
  siblingsByParent.set(targetParentId, targetSiblings)

  const updated: BlueprintNode[] = []
  for (const [parentId, siblings] of siblingsByParent.entries()) {
    siblings.forEach((node, index) => {
      updated.push({
        ...node,
        parentId,
        order: index,
      })
    })
  }

  return normalizeBlueprintTree(updated)
}

/**
 * Interactive Blueprint Tree built on @headless-tree/react with drag-and-drop sibling reordering
 * and nesting/unnesting (`A -> (B, C)`), keyboard navigation, inline title & prompt editing,
 * thesis editing, deterministic Draft order sync, and `unlinked` auto-recovery controls.
 */
export function BlueprintTree({
  article,
  activeFileHash,
  isSaving,
  isReordering,
  isReconciling,
  error,
  focusedNodeId,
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
  const [pendingFocusTitleId, setPendingFocusTitleId] = useState<string | null>(null)
  const [isRootDropOver, setIsRootDropOver] = useState(false)
  const [hasUnsavedText, setHasUnsavedText] = useState(false)

  const localNodesRef = useRef(localNodes)
  const localThesisRef = useRef(localThesis)
  const isFilteredRef = useRef(false)
  const articleFilePathRef = useRef(article.sidecar.filePath)
  const saveTimerRef = useRef<number | null>(null)
  const pendingTextSaveRef = useRef(false)
  const cardRefs = useRef(new Map<string, HTMLDivElement>())
  const titleInputRefs = useRef(new Map<string, HTMLInputElement>())

  const isFiltered = statusFilter !== "all"

  useEffect(() => {
    localNodesRef.current = localNodes
    localThesisRef.current = localThesis
    isFilteredRef.current = isFiltered
  }, [isFiltered, localNodes, localThesis])

  const clearSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
  }, [])

  // Sync local blueprint state when switching articles or receiving fresh server reconciliation updates.
  useEffect(() => {
    const switchedArticle = article.sidecar.filePath !== articleFilePathRef.current
    if (switchedArticle) {
      clearSaveTimer()
      pendingTextSaveRef.current = false
      articleFilePathRef.current = article.sidecar.filePath
      setHasUnsavedText(false)
      setLocalNodes(normalizeBlueprintTree(article.sidecar.nodes))
      setLocalThesis(article.sidecar.thesis)
      setCollapsedPrompts(new Set())
      setExpandedProsePreviews(new Set())
      setStatusFilter("all")
      return
    }

    if (pendingTextSaveRef.current) {
      return
    }

    setLocalNodes(normalizeBlueprintTree(article.sidecar.nodes))
    setLocalThesis(article.sidecar.thesis)
  }, [article.sidecar.filePath, article.sidecar.nodes, article.sidecar.thesis, clearSaveTimer])

  // Clear pending debounce timers on unmount.
  useEffect(() => clearSaveTimer, [clearSaveTimer])

  const persistNow = useCallback(
    async (nodesToSave: BlueprintNode[], thesisToSave: string): Promise<void> => {
      clearSaveTimer()
      pendingTextSaveRef.current = false
      setHasUnsavedText(false)
      try {
        await onUpdateBlueprint(nodesToSave, thesisToSave)
      } catch {
        // Error surfaced in banner via useArticle.
      }
    },
    [clearSaveTimer, onUpdateBlueprint]
  )

  const scheduleTextPersist = useCallback(() => {
    clearSaveTimer()
    pendingTextSaveRef.current = true
    setHasUnsavedText(true)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      void persistNow(localNodesRef.current, localThesisRef.current)
    }, TEXT_SAVE_DEBOUNCE_MS)
  }, [clearSaveTimer, persistNow])

  const flushTextPersist = useCallback(() => {
    if (!pendingTextSaveRef.current) {
      return
    }
    void persistNow(localNodesRef.current, localThesisRef.current)
  }, [persistNow])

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
    const currentIndex = buildTreeIndex(currentNodes)
    const currentById = new Map(currentNodes.map(node => [node.id, node]))
    const entries: BlueprintGenerationNode[] = []

    const visit = (id: string): void => {
      const node = currentById.get(id)
      if (!node) {
        return
      }
      const depth = Math.max(0, getNodeDepth(id, currentById))
      entries.push({ node, headingLevel: Math.min(6, depth + 2) })
      for (const childId of currentIndex.get(id)?.childrenIds ?? []) {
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
        headingLevel: Math.min(6, Math.max(0, getNodeDepth(node.id, byId)) + 2),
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
      headingLevel: Math.min(6, Math.max(0, getNodeDepth(node.id, byId)) + 2),
    }))
    if (entries.length < 2) {
      return
    }
    await onSmoothTransitions(entries)
  }, [onSmoothTransitions, persistNow])

  const canDropItems = useCallback(
    (items: ItemInstance<TreeNodeRecord>[], target: DragTarget<TreeNodeRecord>): boolean => {
      if (isFilteredRef.current || items.length === 0) {
        return false
      }
      const targetId = target.item.getId()
      const targetParentId = targetId === ROOT_ITEM_ID ? null : targetId
      const targetParentDepth = getNodeDepth(targetParentId, nodeById)

      return items.every(item => {
        const draggedId = item.getId()
        if (draggedId === ROOT_ITEM_ID || draggedId === targetParentId) {
          return false
        }
        if (isDescendant(targetParentId, draggedId, nodeById)) {
          return false
        }
        const subtreeHeight = getSubtreeHeight(draggedId, indexMap)
        const nextDepth = targetParentDepth + 1
        return nextDepth + subtreeHeight <= MAX_TREE_DEPTH
      })
    },
    [indexMap, nodeById]
  )

  const handleDrop = useCallback(
    async (items: ItemInstance<TreeNodeRecord>[], target: DragTarget<TreeNodeRecord>) => {
      if (!canDropItems(items, target)) {
        return
      }
      const draggedIds = items.map(item => item.getId())
      const targetId = target.item.getId()
      const targetParentId = targetId === ROOT_ITEM_ID ? null : targetId
      const insertionIndex = isOrderedDragTarget(target) ? target.insertionIndex : undefined

      const nextNodes = moveNodesInTree({
        nodes: localNodesRef.current,
        movedIds: draggedIds,
        targetParentId,
        insertionIndex,
      })
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)

      if (!isOrderedDragTarget(target) && targetId !== ROOT_ITEM_ID && !target.item.isExpanded()) {
        target.item.expand()
      }

      await persistNow(nextNodes, localThesisRef.current)
    },
    [canDropItems, persistNow]
  )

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
    canReorder: true,
    reorderAreaPercentage: 0.28,
    seperateDragHandle: true,
    openOnDropDelay: 400,
    canDrag: items => !isFilteredRef.current && items.length > 0 && items.every(item => item.getId() !== ROOT_ITEM_ID),
    canDrop: canDropItems,
    onDrop: handleDrop,
    indent: TREE_INDENT_PX,
    features: [syncDataLoaderFeature, selectionFeature, hotkeysCoreFeature, dragAndDropFeature, expandAllFeature],
  })

  // Rebuild headless-tree whenever the blueprint node hierarchy changes and keep parent sections expanded by default.
  const expandedInitializedForRef = useRef<string | null>(null)
  useEffect(() => {
    if (indexMap.size > 0) {
      tree.rebuildTree()
    }
    if (expandedInitializedForRef.current !== article.sidecar.filePath && localNodes.length > 0) {
      expandedInitializedForRef.current = article.sidecar.filePath
      tree.expandAll()
    }
  }, [article.sidecar.filePath, indexMap, localNodes.length, tree])

  // Auto-focus newly added node titles cleanly.
  useEffect(() => {
    if (!pendingFocusTitleId) {
      return
    }
    const input = titleInputRefs.current.get(pendingFocusTitleId)
    if (input) {
      input.focus()
      input.select()
      setPendingFocusTitleId(null)
    }
  }, [pendingFocusTitleId])

  // Scroll to and highlight a node when jumping from the Draft section gutter.
  useEffect(() => {
    if (!focusedNodeId) {
      return
    }
    const card = cardRefs.current.get(focusedNodeId)
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" })
    }
  }, [focusedNodeId])

  const handleAddSection = useCallback(
    (parentId: string | null) => {
      if (parentId !== null) {
        const parentDepth = getNodeDepth(parentId, nodeById)
        if (parentDepth + 1 > MAX_TREE_DEPTH) {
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
      setLocalNodes(nextNodes)
      setStatusFilter("all")
      setPendingFocusTitleId(newNode.id)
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
      const nextDepth = getNodeDepth(prevSibling.id, nodeById) + 1
      const subtreeHeight = getSubtreeHeight(nodeId, indexMap)
      if (nextDepth + subtreeHeight > MAX_TREE_DEPTH) {
        return
      }

      const nextNodes = moveNodesInTree({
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
    [indexMap, nodeById, persistNow, tree]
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
      const nextNodes = moveNodesInTree({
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
      await persistNow(localNodesRef.current, localThesisRef.current)
    }
    try {
      const result = await onReorderDraft(activeFileHash)
      if (result?.changed) {
        onDraftReordered(result.file)
      }
    } catch {
      // Error displayed in the Blueprint error banner.
    }
  }, [activeFileHash, onDraftReordered, onReorderDraft, persistNow])

  const handleResyncFromDraft = useCallback(async () => {
    clearSaveTimer()
    pendingTextSaveRef.current = false
    setHasUnsavedText(false)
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

  // Root drop zone lets writers drag nested subsections back to top-level H2 cleanly.
  const handleRootDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (isFilteredRef.current) {
      return
    }
    const draggedItems = tree.getState().dnd?.draggedItems
    if (!draggedItems || draggedItems.length === 0) {
      return
    }
    if (draggedItems.some(item => (item.getItemData().node?.parentId ?? null) !== null)) {
      event.preventDefault()
      setIsRootDropOver(true)
    }
  }

  const handleRootDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
    event.preventDefault()
    setIsRootDropOver(false)
    if (isFilteredRef.current) {
      return
    }
    const draggedItems = tree.getState().dnd?.draggedItems
    if (!draggedItems || draggedItems.length === 0) {
      return
    }
    const draggedIds = draggedItems.map(item => item.getId()).filter(id => id !== ROOT_ITEM_ID)
    if (draggedIds.length === 0) {
      return
    }
    const nextNodes = moveNodesInTree({
      nodes: localNodesRef.current,
      movedIds: draggedIds,
      targetParentId: null,
    })
    localNodesRef.current = nextNodes
    setLocalNodes(nextNodes)
    await persistNow(nextNodes, localThesisRef.current)
  }

  const items = tree.getItems()
  const visibleItems = useMemo(() => {
    if (!isFiltered) {
      return items
    }
    return items.filter(item => item.getItemData().node?.status === statusFilter)
  }, [isFiltered, items, statusFilter])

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

  const dragTarget = tree.getDragTarget()
  const showDragLine = !isFiltered && dragTarget !== null && isOrderedDragTarget(dragTarget)
  const unlinkedCount = statusCounts.unlinked
  const staleCount = statusCounts.stale
  const generatableCount = statusCounts.empty + statusCounts.stale + statusCounts.unlinked
  const linkedSectionCount = article.sectionGutter.filter(item => item.startLine !== null).length
  const canRunAgentActions = isAgentReady && !isAgentBusy
  const agentDisabledReason = !isAgentReady
    ? "Connect OpenCode in the Chat pane to run AI generation"
    : "Wait for the current AI turn to finish"

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Blueprint Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/80 bg-panel/40 px-2.5 py-1.5 @[480px]:gap-2 @[480px]:px-3">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Button variant="secondary" size="xs" onClick={() => handleAddSection(null)}>
            <Plus className="size-3" />
            <span>Add section</span>
          </Button>

          {onGenerateAll ? (
            <Tooltip
              content={
                !canRunAgentActions
                  ? agentDisabledReason
                  : generatableCount === 0
                    ? "All blueprint sections are already synced"
                    : `Expand ${generatableCount} empty, stale, or unlinked ${generatableCount === 1 ? "section" : "sections"} via diff proposals`
              }
              side="bottom"
            >
              <Button
                variant={generatableCount > 0 && canRunAgentActions ? "accent" : "ghost"}
                size="xs"
                disabled={!canRunAgentActions || generatableCount === 0}
                onClick={() => void handleTriggerGenerateAll()}
              >
                {isAgentBusy ? <Loader2 className="size-3 animate-spin" /> : <Sparkles className="size-3" />}
                <span>Generate all{generatableCount > 0 ? ` (${generatableCount})` : ""}</span>
              </Button>
            </Tooltip>
          ) : null}

          {/* Secondary actions inline at >= 480px */}
          <div className="hidden items-center gap-1.5 @[480px]:flex">
            {onSmoothTransitions ? (
              <Tooltip
                content={
                  !canRunAgentActions
                    ? agentDisabledReason
                    : linkedSectionCount < 2
                      ? "Draft at least two linked sections before smoothing transitions"
                      : "Review section transitions (especially after reordering) and propose light bridging edits"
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
            ) : null}

            <Tooltip
              content={
                article.orderMatchesDraft
                  ? "Blueprint section order and heading levels match Draft"
                  : "Deterministically reorder Markdown headings & adjust levels to match Blueprint without changing prose"
              }
              side="bottom"
            >
              <Button
                variant={article.orderMatchesDraft ? "ghost" : "accent"}
                size="xs"
                disabled={article.orderMatchesDraft || isReordering || localNodes.length === 0}
                onClick={() => void handleSyncOrderToDraft()}
              >
                {isReordering ? <Loader2 className="size-3 animate-spin" /> : <ArrowDownUp className="size-3" />}
                <span>Sync order to Draft</span>
              </Button>
            </Tooltip>

            <Tooltip content="Re-parse Markdown headings and reconcile Blueprint nodes from Draft" side="bottom">
              <Button variant="ghost" size="xs" disabled={isReconciling} onClick={() => void handleResyncFromDraft()}>
                <RefreshCw className={cn("size-3", isReconciling && "animate-spin")} />
                <span>Re-sync from Draft</span>
              </Button>
            </Tooltip>
          </div>

          {/* Compact overflow menu for secondary toolbar actions below 480px */}
          <div className="inline-flex items-center @[480px]:hidden">
            <Menu>
              <Tooltip content="More Blueprint actions" side="bottom">
                <MenuTrigger
                  aria-label="More blueprint actions"
                  className={cn(
                    "relative inline-flex h-6 w-6 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
                    !article.orderMatchesDraft &&
                      localNodes.length > 0 &&
                      "border-accent-warm/35 bg-accent-warm-soft text-accent-warm"
                  )}
                >
                  <MoreHorizontal className="size-3.5" />
                </MenuTrigger>
              </Tooltip>

              <MenuContent align="start" className="w-52">
                {onSmoothTransitions ? (
                  <MenuItem
                    disabled={!canRunAgentActions || linkedSectionCount < 2}
                    onClick={() => void handleTriggerSmoothTransitions()}
                  >
                    <span className="flex items-center gap-2">
                      <Wand2 className="size-3.5 text-muted-foreground" />
                      <span>Smooth transitions</span>
                    </span>
                  </MenuItem>
                ) : null}

                <MenuItem
                  disabled={article.orderMatchesDraft || isReordering || localNodes.length === 0}
                  onClick={() => void handleSyncOrderToDraft()}
                >
                  <span className="flex items-center gap-2">
                    {isReordering ? (
                      <Loader2 className="size-3.5 animate-spin text-accent-warm" />
                    ) : (
                      <ArrowDownUp className="size-3.5 text-accent-warm" />
                    )}
                    <span>Sync order to Draft</span>
                  </span>
                </MenuItem>

                <MenuItem disabled={isReconciling} onClick={() => void handleResyncFromDraft()}>
                  <span className="flex items-center gap-2">
                    <RefreshCw className={cn("size-3.5 text-muted-foreground", isReconciling && "animate-spin")} />
                    <span>Re-sync from Draft</span>
                  </span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {unlinkedCount > 0 ? (
            <Badge
              variant="outline"
              className="hidden border-destructive/40 bg-destructive/10 font-mono text-destructive @[480px]:inline-flex"
            >
              {unlinkedCount} unlinked
            </Badge>
          ) : null}
          {staleCount > 0 ? (
            <Badge variant="warm" className="hidden font-mono @[480px]:inline-flex">
              {staleCount} stale
            </Badge>
          ) : null}
          {isSaving || hasUnsavedText ? (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
              <Loader2 className="size-2.5 animate-spin" />
              <span>Saving...</span>
            </span>
          ) : null}

          <div className="flex items-center gap-0.5 @[480px]:ml-1">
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

      {/* Status Filter Pills Strip */}
      {localNodes.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/70 bg-panel/25 px-2.5 py-1.5 @[480px]:gap-2 @[480px]:px-3">
          <div
            className="flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto @[480px]:flex-wrap @[480px]:overflow-visible"
            role="group"
            aria-label="Filter blueprint sections by status"
          >
            <Filter className="mr-0.5 size-3 shrink-0 text-muted-foreground" />
            {filterPills.map(pill => {
              const isSelected = statusFilter === pill.id
              return (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => handleSelectStatusFilter(pill.id)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring @[480px]:px-2",
                    isSelected
                      ? "border-accent-warm/50 bg-accent-warm-soft font-medium text-accent-warm"
                      : "border-border/80 bg-surface/70 text-muted-foreground hover:border-border-strong hover:text-foreground"
                  )}
                >
                  <span>{pill.label}</span>
                  <span
                    className={cn(
                      "rounded-full px-1 font-mono text-[9px]",
                      isSelected ? "bg-accent-warm/20 text-accent-warm" : "bg-muted text-muted-foreground"
                    )}
                  >
                    {pill.count}
                  </span>
                </button>
              )
            })}

            {isFiltered ? (
              <button
                type="button"
                onClick={() => handleSelectStatusFilter("all")}
                className="ml-0.5 inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-border-strong bg-surface px-2 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:bg-surface-hover"
              >
                <X className="size-2.5" />
                <span>Clear filter</span>
              </button>
            ) : null}
          </div>

          {isFiltered ? (
            <span className="font-mono text-[10px] text-muted-foreground">
              Showing {visibleItems.length} of {localNodes.length} · drag-reorder paused
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Error Banner */}
      {error ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive"
        >
          <span className="truncate">{error}</span>
          <button
            type="button"
            aria-label="Dismiss blueprint error"
            onClick={onClearError}
            className="rounded p-0.5 hover:bg-destructive/15"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      {/* Scrollable Blueprint Workspace */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-3 py-3.5 @[480px]:gap-4 @[480px]:px-5 @[480px]:py-5">
          {/* Article Title & Thesis Card */}
          <div className="rounded-md border border-border bg-surface/75 px-3.5 py-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label
                htmlFor="blueprint-thesis-input"
                className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground"
              >
                Article Thesis &amp; Angle
              </label>
              {article.articleTitle ? (
                <span className="truncate font-serif text-xs text-muted-foreground" title={article.articleTitle}>
                  # {article.articleTitle}
                </span>
              ) : null}
            </div>
            <textarea
              id="blueprint-thesis-input"
              rows={2}
              value={localThesis}
              onChange={event => handleThesisChange(event.target.value)}
              onBlur={flushTextPersist}
              placeholder="Core thesis, target reader, or argument arc for this article..."
              className="w-full resize-none rounded border border-border/70 bg-background/70 px-2.5 py-1.5 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:border-accent-warm focus:outline-none"
            />
          </div>

          {/* Pending Order Sync Callout */}
          {!article.orderMatchesDraft && localNodes.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-accent-warm/35 bg-accent-warm-soft px-3.5 py-2 text-xs">
              <span className="text-foreground">
                Blueprint order or nesting differs from{" "}
                <code className="font-mono text-[11px]">{article.sidecar.filePath}</code>. Syncing reorders headings
                deterministically without altering prose.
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
            className="relative flex flex-col gap-2 pb-4 focus:outline-none"
          >
            {localNodes.length === 0 ? (
              <div className="rounded-md border border-dashed border-border-strong bg-surface/50 px-6 py-10 text-center">
                <p className="text-sm font-medium text-foreground">No sections outlined yet</p>
                <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
                  Add Blueprint section cards here to plan your hierarchy (H2 → H3 → H4), or add{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">##</code> headings in Draft view
                  to auto-populate this tree.
                </p>
                <div className="mt-4 flex items-center justify-center gap-2">
                  <Button variant="default" size="sm" onClick={() => handleAddSection(null)}>
                    <Plus className="size-3.5" />
                    <span>Add first section</span>
                  </Button>
                </div>
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="rounded-md border border-dashed border-border-strong bg-surface/50 px-6 py-8 text-center">
                <p className="text-xs font-medium text-foreground">No {statusFilter} sections in this article</p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Clear the active status filter to view and reorder all {localNodes.length}{" "}
                  {localNodes.length === 1 ? "section" : "sections"}.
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
                  const isLinkedToDraft = gutterItem?.startLine !== null && gutterItem?.startLine !== undefined
                  const isNestTarget = !isFiltered && item.isUnorderedDragTarget()
                  const isHighlighted = focusedNodeId === node.id
                  const itemProps = item.getProps()
                  const canAddChild = level < MAX_TREE_DEPTH
                  const canOutdent = !isFiltered && node.parentId !== null
                  const canIndent =
                    !isFiltered &&
                    item.getItemMeta().posInSet > 0 &&
                    level + getSubtreeHeight(node.id, indexMap) < MAX_TREE_DEPTH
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
                      style={{ marginLeft: isFiltered ? "0px" : `${level * TREE_INDENT_PX}px` }}
                      className={cn(
                        "group relative rounded-md border border-border bg-surface/90 transition-colors outline-none",
                        !isFiltered && level > 0 && "border-l-2 border-l-accent-warm/55",
                        item.isFocused() && "border-border-strong ring-1 ring-ring/40",
                        isHighlighted && "border-accent-warm ring-2 ring-accent-warm/45",
                        isNestTarget && "border-accent-warm bg-accent-warm-soft/45 ring-2 ring-accent-warm/60",
                        node.status === "unlinked" && "border-destructive/40"
                      )}
                    >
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
                              className="pointer-events-none absolute -top-2.5 bottom-[-1px] w-px bg-border-strong/75"
                            />
                          ))}
                          {connector.isLastSibling ? (
                            <span
                              aria-hidden="true"
                              style={{
                                left: `${-(TREE_INDENT_PX - TREE_RAIL_OFFSET_PX)}px`,
                                width: `${TREE_INDENT_PX - TREE_RAIL_OFFSET_PX}px`,
                              }}
                              className="pointer-events-none absolute -top-2.5 h-[29px] rounded-bl-md border-b border-l border-border-strong"
                            />
                          ) : (
                            <>
                              <span
                                aria-hidden="true"
                                style={{
                                  left: `${-(TREE_INDENT_PX - TREE_RAIL_OFFSET_PX)}px`,
                                }}
                                className="pointer-events-none absolute -top-2.5 bottom-[-1px] w-px bg-border-strong"
                              />
                              <span
                                aria-hidden="true"
                                style={{
                                  left: `${-(TREE_INDENT_PX - TREE_RAIL_OFFSET_PX)}px`,
                                  width: `${TREE_INDENT_PX - TREE_RAIL_OFFSET_PX}px`,
                                }}
                                className="pointer-events-none absolute top-[9px] h-[10px] rounded-bl-md border-b border-l border-border-strong"
                              />
                            </>
                          )}
                        </>
                      ) : null}

                      {/* Filtered Parent Context Breadcrumb */}
                      {isFiltered && parentNode ? (
                        <div className="flex items-center gap-1 border-b border-border/60 bg-panel/45 px-3 py-1 font-mono text-[10px] text-muted-foreground">
                          <CornerDownRight className="size-2.5 shrink-0 text-accent-warm" />
                          <span className="truncate">Under: {parentNode.title || "Untitled section"}</span>
                        </div>
                      ) : null}

                      {/* Card Header: 2 clean rows below 480px container width, single row at >= 480px */}
                      <div className="flex flex-col gap-1.5 px-2.5 py-2 @[480px]:flex-row @[480px]:items-center">
                        {/* Row 1: drag handle, collapse toggle, heading level, title input, Diff chip, status pill */}
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          {/* Dedicated Drag Handle so inputs/textareas stay selectable */}
                          <button
                            type="button"
                            {...(isFiltered ? {} : item.getDragHandleProps())}
                            disabled={isFiltered}
                            aria-label={isFiltered ? `Drag disabled while filtered` : `Drag ${node.title}`}
                            title={
                              isFiltered
                                ? "Clear status filter to drag-reorder sections"
                                : "Drag to reorder or nest under another section"
                            }
                            onClick={event => event.stopPropagation()}
                            className={cn(
                              "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 transition-colors",
                              isFiltered
                                ? "cursor-not-allowed opacity-35"
                                : "cursor-grab hover:bg-surface-hover hover:text-foreground active:cursor-grabbing"
                            )}
                          >
                            <GripVertical className="size-3.5" />
                          </button>

                          {/* Children Expand/Collapse Toggle */}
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
                          ) : (
                            <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground/40">
                              {level > 0 ? (
                                <CornerDownRight className="size-3" />
                              ) : (
                                <span className="size-1.5 rounded-full bg-border-strong" />
                              )}
                            </span>
                          )}

                          {/* Heading Level Pill */}
                          <span className="shrink-0 rounded border border-border bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted-foreground">
                            H{headingLevel}
                          </span>

                          {/* Editable Section Title */}
                          <input
                            ref={el => {
                              if (el) {
                                titleInputRefs.current.set(node.id, el)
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
                            placeholder="Section heading..."
                            className="min-w-0 flex-1 rounded bg-transparent px-1.5 py-0.5 text-sm font-medium text-foreground placeholder:text-muted-foreground/60 hover:bg-background/50 focus:bg-background focus:ring-1 focus:ring-ring focus:outline-none"
                          />

                          {/* Pending Proposal Chip */}
                          {pendingProposal && onReviewProposal ? (
                            <Tooltip content="Review pending AI diff for this section" side="top">
                              <button
                                type="button"
                                onClick={event => {
                                  event.stopPropagation()
                                  onReviewProposal(pendingProposal.id)
                                }}
                                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-accent-warm/45 bg-accent-warm-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent-warm transition-colors hover:bg-accent-warm/20"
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
                          className="flex flex-wrap items-center gap-0.5 border-t border-border/50 pt-1.5 @[480px]:shrink-0 @[480px]:flex-nowrap @[480px]:border-t-0 @[480px]:pt-0"
                          onClick={event => event.stopPropagation()}
                        >
                          {onGenerateSection ? (
                            <Tooltip
                              content={
                                canRunAgentActions
                                  ? `Generate "${node.title || "section"}" in isolation via AI diff proposal`
                                  : agentDisabledReason
                              }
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
                                canRunAgentActions
                                  ? `Generate branch "${node.title}" + child subsections in order`
                                  : agentDisabledReason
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
                            <Tooltip content="Target section in Chat" side="top">
                              <button
                                type="button"
                                aria-label={`Target ${node.title} in Chat`}
                                onClick={() => onTargetNodeInChat(node)}
                                className="rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                              >
                                <MessageSquarePlus className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          <Tooltip
                            content={isPromptCollapsed ? "Show writing prompt" : "Hide writing prompt"}
                            side="top"
                          >
                            <button
                              type="button"
                              aria-label={isPromptCollapsed ? "Show prompt" : "Hide prompt"}
                              onClick={() => togglePromptCollapsed(node.id)}
                              className={cn(
                                "rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                                !isPromptCollapsed && node.prompt.trim().length > 0 && "text-accent-warm"
                              )}
                            >
                              <MessageSquareText className="size-3.5" />
                            </button>
                          </Tooltip>

                          {isLinkedToDraft && gutterItem ? (
                            <Tooltip content={`Jump to Draft line ${gutterItem.startLine}`} side="top">
                              <button
                                type="button"
                                aria-label={`Jump to Draft section ${node.title}`}
                                onClick={() => onJumpToDraftSection(gutterItem)}
                                className="rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-accent-warm"
                              >
                                <ArrowUpRight className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          {canAddChild ? (
                            <Tooltip content={`Add H${Math.min(6, headingLevel + 1)} child section`} side="top">
                              <button
                                type="button"
                                aria-label={`Add child section under ${node.title}`}
                                onClick={() => handleAddSection(node.id)}
                                className="rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                              >
                                <Plus className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          {canOutdent ? (
                            <Tooltip content="Outdent section one level" side="top">
                              <button
                                type="button"
                                aria-label={`Outdent ${node.title}`}
                                onClick={() => handleOutdentNode(node.id)}
                                className="inline-flex rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                              >
                                <ArrowLeftToLine className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          {canIndent ? (
                            <Tooltip content="Nest under previous sibling" side="top">
                              <button
                                type="button"
                                aria-label={`Indent ${node.title}`}
                                onClick={() => handleIndentNode(node.id)}
                                className="inline-flex rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                              >
                                <ArrowRightToLine className="size-3.5" />
                              </button>
                            </Tooltip>
                          ) : null}

                          <Tooltip
                            content={
                              isLinkedToDraft
                                ? "Delete node (heading remains in Draft until removed there)"
                                : "Delete node"
                            }
                            side="top"
                          >
                            <button
                              type="button"
                              aria-label={`Delete section ${node.title}`}
                              onClick={() => handleDeleteNode(node.id)}
                              className="rounded p-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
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
                            <span>Heading missing from Markdown — your prompt was preserved.</span>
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

                      {/* Inline Editable Writing Prompt */}
                      {!isPromptCollapsed ? (
                        <div
                          onClick={event => event.stopPropagation()}
                          className="border-t border-border/60 bg-background/35 px-3 py-2"
                        >
                          <textarea
                            rows={2}
                            value={node.prompt}
                            onChange={event => handlePromptChange(node.id, event.target.value)}
                            onBlur={flushTextPersist}
                            onKeyDown={event => {
                              // Keep tree keyboard navigation from intercepting editing inside the prompt textarea.
                              event.stopPropagation()
                            }}
                            aria-label={`Writing prompt for ${node.title}`}
                            placeholder="Bullet points, angle, or instructions for this section..."
                            className="w-full resize-y rounded border border-transparent bg-transparent px-1.5 py-1 text-xs leading-relaxed text-foreground/90 placeholder:text-muted-foreground/65 hover:border-border/70 focus:border-accent-warm/70 focus:bg-background focus:outline-none"
                          />
                        </div>
                      ) : null}

                      {/* Expandable Read-Only Draft Prose Preview */}
                      {isProsePreviewOpen && hasDraftedProse ? (
                        <div
                          onClick={event => event.stopPropagation()}
                          className="border-t border-border/60 bg-panel/45 px-3 py-2"
                        >
                          <div className="mb-1 font-mono text-[10px] text-muted-foreground">Draft prose preview</div>
                          <div className="loreloom-chat-md max-h-28 overflow-y-auto rounded border border-border/60 bg-background/70 px-2.5 py-2 text-xs leading-relaxed text-foreground/90">
                            <Markdown remarkPlugins={[remarkGfm]}>{sectionBody}</Markdown>
                          </div>
                        </div>
                      ) : null}

                      {/* Card Metadata Footer: Per-Section Word Count, Prose Preview Toggle & Draft Link */}
                      <div
                        onClick={event => event.stopPropagation()}
                        className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-panel/30 px-3 py-1.5 text-[10px] text-muted-foreground"
                      >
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

                        <div className="flex items-center gap-2.5">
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

                {/* Ordered Drag-and-Drop Insertion Indicator Line */}
                {showDragLine ? (
                  <div
                    style={tree.getDragLineStyle(-1, 0)}
                    className="pointer-events-none z-20 h-0.5 rounded-full bg-accent-warm shadow-xs"
                  />
                ) : null}

                {/* Root Drop Zone to Unnest Subsections back to Top-Level H2 */}
                {!isFiltered ? (
                  <div
                    onDragOver={handleRootDragOver}
                    onDragLeave={() => setIsRootDropOver(false)}
                    onDrop={event => void handleRootDrop(event)}
                    className={cn(
                      "mt-1 flex min-h-8 items-center justify-center rounded-md border border-dashed border-transparent px-3 text-[11px] text-muted-foreground transition-colors",
                      isRootDropOver && "border-accent-warm bg-accent-warm-soft/60 text-foreground"
                    )}
                  >
                    {isRootDropOver ? "Drop here to move section to top level (H2)" : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
