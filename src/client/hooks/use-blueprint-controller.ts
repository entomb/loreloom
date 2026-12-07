import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { DragEvent } from "react"
import { expandAllFeature, hotkeysCoreFeature, selectionFeature, syncDataLoaderFeature } from "@headless-tree/core"
import type { ItemInstance } from "@headless-tree/core"
import { useTree } from "@headless-tree/react"
import type {
  ArticleSidecarResponse,
  DeleteSectionResponse,
  ReorderDraftResponse,
  WorkspaceFileResponse,
} from "@shared/api-contracts"
import type { BlueprintNode, EditProposal, ParsedMarkdownSection, SectionHeadingLevel } from "@shared/domain-types"
import { createBlueprintDragGhost } from "@/components/blueprint/blueprint-drag-ghost"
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
  moveBlueprintNodes,
  normalizeBlueprintTree,
} from "@/lib/blueprint-dnd"
import type { BlueprintDropIntent } from "@/lib/blueprint-dnd"
import type { BlueprintGenerationNode } from "@/lib/blueprint-prompts"

const ROOT_ITEM_ID = "__blueprint_root__"
export const BLUEPRINT_TREE_INDENT_PX = 24
export const BLUEPRINT_TREE_RAIL_OFFSET_PX = 10
const TEXT_SAVE_DEBOUNCE_MS = 550
const AUTO_EXPAND_HOVER_MS = 450
const JUMP_HIGHLIGHT_MS = 1600
const DRAG_DATA_MIME = "application/x-loreloom-blueprint-node"

export type BlueprintStatusFilter = "all" | "empty" | "stale" | "synced" | "unlinked" | "draft"

export interface BlueprintTreeNodeRecord {
  id: string
  node: BlueprintNode | null
  childrenIds: string[]
}

export interface BlueprintTreeConnectorGeometry {
  /** Ancestor vertical rail depths that continue past this row because an ancestor has later visible siblings. */
  continuingDepths: number[]
  /** True when this node is the last visible sibling under its immediate parent. */
  isLastSibling: boolean
}

export interface BlueprintFilterPill {
  id: BlueprintStatusFilter
  label: string
  count: number
}

/** Explicit Draft → Blueprint navigation (for example "Open card in Blueprint" in the Draft outline). */
export interface BlueprintJumpTarget {
  nodeId: string
  /** Changes on every jump so jumping to the same card again re-scrolls and re-flashes it. */
  nonce: number
}

/** Pending confirmation metadata when deleting a linked Blueprint section with non-empty Draft prose. */
export interface PendingDeleteSectionState {
  nodeId: string
  title: string
  descendantCount: number
  proseSectionCount: number
}

export interface UseBlueprintControllerOptions {
  article: ArticleSidecarResponse
  workspacePath?: string | null
  activeFileHash: string
  /** Explicit jump; centers the card and flashes its transient ring. */
  jumpTarget?: BlueprintJumpTarget | null
  /** Passively scrolls the active card into view (Draft -> Blueprint sync) without stealing focus or flashing. */
  passiveScrollNodeId?: string | null
  pendingProposals?: EditProposal[]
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
  onGenerateSection?: (node: BlueprintNode, headingLevel: number) => Promise<void>
  onGenerateBranch?: (rootNode: BlueprintNode, branchNodes: BlueprintGenerationNode[]) => Promise<void>
  onGenerateAll?: (targetNodes: BlueprintGenerationNode[]) => Promise<void>
  onSmoothTransitions?: (orderedNodes: BlueprintGenerationNode[]) => Promise<void>
}

function computeTreeConnectors(
  items: readonly ItemInstance<BlueprintTreeNodeRecord>[]
): ReadonlyMap<string, BlueprintTreeConnectorGeometry> {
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

  const result = new Map<string, BlueprintTreeConnectorGeometry>()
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

function buildTreeIndex(nodes: readonly BlueprintNode[]): Map<string, BlueprintTreeNodeRecord> {
  const childrenMap = buildBlueprintChildrenMap(nodes)
  const map = new Map<string, BlueprintTreeNodeRecord>()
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
 * Headless state machine for `BlueprintTree`: owns debounced persistence, flush-on-switch/unmount,
 * `BLUEPRINT_CONFLICT` revision conflict handling, `@headless-tree/react` tree projection, drag-and-drop,
 * status filtering, and AI generation triggers.
 */
export function useBlueprintController({
  article,
  workspacePath = null,
  activeFileHash,
  jumpTarget = null,
  passiveScrollNodeId = null,
  pendingProposals = [],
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
}: UseBlueprintControllerOptions) {
  const [localNodes, setLocalNodes] = useState<BlueprintNode[]>(() => normalizeBlueprintTree(article.sidecar.nodes))
  const [localThesis, setLocalThesis] = useState<string>(article.sidecar.thesis)
  const [collapsedPrompts, setCollapsedPrompts] = useState<Set<string>>(() => new Set())
  const [expandedProsePreviews, setExpandedProsePreviews] = useState<Set<string>>(() => new Set())
  const [statusFilter, setStatusFilter] = useState<BlueprintStatusFilter>("all")
  const [searchQuery, setSearchQuery] = useState("")
  const [clearedJumpNonce, setClearedJumpNonce] = useState<number | null>(null)
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null)
  const [dropIntent, setDropIntent] = useState<BlueprintDropIntent | null>(null)
  const [isRootDropOver, setIsRootDropOver] = useState(false)
  const [hasUnsavedText, setHasUnsavedText] = useState(false)
  const [lastSaveFailed, setLastSaveFailed] = useState(false)
  const [revisionConflict, setRevisionConflict] = useState<string | null>(null)
  const [pendingDeleteSection, setPendingDeleteSection] = useState<PendingDeleteSectionState | null>(null)
  const [isDeletingSection, setIsDeletingSection] = useState(false)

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

  const normalizedSearch = searchQuery.trim().toLowerCase()
  const isFiltered = statusFilter !== "all" || normalizedSearch.length > 0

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
      setPendingDeleteSection(null)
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
    ): Promise<ArticleSidecarResponse | null> => {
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
          return updated ?? null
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
        return updated ?? null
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
        return null
      }
    },
    [clearSaveTimer, onUpdateBlueprint]
  )

  const persistAndSyncStructure = useCallback(
    async (nextNodes: BlueprintNode[]): Promise<void> => {
      const updated = await persistNow(nextNodes, localThesisRef.current)
      if (!updated || updated.orderMatchesDraft) {
        return
      }
      try {
        const result = await onReorderDraft(activeFileHash)
        if (result?.changed) {
          onDraftReordered?.(result.file)
        }
      } catch {
        // Error surfaces via the Blueprint error banner and Sync order stays available as a manual retry.
      }
    },
    [activeFileHash, onDraftReordered, onReorderDraft, persistNow]
  )

  const scheduleTextPersist = useCallback(() => {
    clearSaveTimer()
    dirtyVersionRef.current += 1
    pendingTextSaveRef.current = true
    hasUnsavedTextRef.current = true
    setHasUnsavedText(true)
    setLastSaveFailed(false)
    if (revisionConflictRef.current !== null) {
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

  const retryPersist = useCallback(() => {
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
      entries.push({ node, headingLevel: node.headingLevel ?? Math.min(6, depth + 2) })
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
        headingLevel: node.headingLevel ?? Math.min(6, Math.max(0, getBlueprintNodeDepth(node.id, byId)) + 2),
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
      headingLevel: node.headingLevel ?? Math.min(6, Math.max(0, getBlueprintNodeDepth(node.id, byId)) + 2),
    }))
    if (entries.length < 2) {
      return
    }
    await onSmoothTransitions(entries)
  }, [onSmoothTransitions, persistNow])

  const tree = useTree<BlueprintTreeNodeRecord>({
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
    isItemFolder: () => true,
    indent: BLUEPRINT_TREE_INDENT_PX,
    features: [syncDataLoaderFeature, selectionFeature, hotkeysCoreFeature, expandAllFeature],
  })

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
    return items.filter(item => {
      const node = item.getItemData().node
      if (!node) {
        return false
      }
      if (statusFilter !== "all" && node.status !== statusFilter) {
        return false
      }
      if (normalizedSearch.length > 0) {
        const titleMatches = node.title.toLowerCase().includes(normalizedSearch)
        const promptMatches = node.prompt.toLowerCase().includes(normalizedSearch)
        const proseMatches = (sectionByNodeId.get(node.id)?.body ?? "").toLowerCase().includes(normalizedSearch)
        return titleMatches || promptMatches || proseMatches
      }
      return true
    })
  }, [isFiltered, items, normalizedSearch, sectionByNodeId, statusFilter])

  // Only explicit Draft → Blueprint jumps scroll the Blueprint pane.
  // Passive card focus is tracked outside this hook so it can highlight the Draft without moving the pane.
  useEffect(() => {
    if (!jumpTarget) {
      return
    }
    const card = cardRefs.current.get(jumpTarget.nodeId)
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" })
    }
    const timer = window.setTimeout(() => {
      setClearedJumpNonce(jumpTarget.nonce)
    }, JUMP_HIGHLIGHT_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [jumpTarget])

  // Passively keep the active Draft section's Blueprint card in view in Split mode without stealing focus.
  useEffect(() => {
    if (!passiveScrollNodeId) {
      return
    }
    const card = cardRefs.current.get(passiveScrollNodeId)
    if (card && typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ behavior: "smooth", block: "nearest" })
    }
  }, [passiveScrollNodeId])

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

  const handleHeadingLevelChange = useCallback(
    (nodeId: string, nextLevel: SectionHeadingLevel) => {
      const nextNodes = localNodesRef.current.map(node => {
        if (node.id !== nodeId) {
          return node
        }
        const updated: BlueprintNode = { ...node }
        if (nextLevel === 0) {
          updated.headingLevel = 0
        } else if (node.anchor?.headingLevel === 0) {
          // Pass an explicit ATX level when promoting a linked `P` section back to a heading so reconciliation flags the change.
          updated.headingLevel = nextLevel
        } else {
          // Heading sections always derive their H2–H6 level from tree nesting depth.
          delete updated.headingLevel
        }
        return updated
      })
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      void persistAndSyncStructure(nextNodes)
    },
    [persistAndSyncStructure]
  )

  const handleThesisChange = useCallback(
    (nextThesis: string) => {
      localThesisRef.current = nextThesis
      setLocalThesis(nextThesis)
      scheduleTextPersist()
    },
    [scheduleTextPersist]
  )

  const executeDeleteNode = useCallback(
    async (nodeId: string): Promise<void> => {
      if (pendingTextSaveRef.current) {
        const flushed = await persistNow(localNodesRef.current, localThesisRef.current)
        if (!flushed) {
          return
        }
      }

      if (onDeleteSection) {
        setIsDeletingSection(true)
        try {
          const result = await onDeleteSection(nodeId, currentTargetRef.current.revision)
          if (result) {
            currentTargetRef.current = {
              ...currentTargetRef.current,
              revision: result.article.revision,
            }
            const normalized = normalizeBlueprintTree(result.article.sidecar.nodes)
            localNodesRef.current = normalized
            setLocalNodes(normalized)
            setPendingDeleteSection(null)
          }
        } catch (deleteError) {
          if (isApiErrorCode(deleteError, "BLUEPRINT_CONFLICT")) {
            const conflictMessage = "Outline changed externally while you were editing."
            revisionConflictRef.current = conflictMessage
            setRevisionConflict(conflictMessage)
            setPendingDeleteSection(null)
          }
        } finally {
          setIsDeletingSection(false)
        }
        return
      }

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
      setPendingDeleteSection(null)
      void persistNow(nextNodes, localThesisRef.current)
    },
    [onDeleteSection, persistNow]
  )

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      const target = localNodesRef.current.find(node => node.id === nodeId)
      if (!target) {
        return
      }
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

      let proseSectionCount = 0
      for (const id of toRemove) {
        const parsedSection = sectionByNodeId.get(id)
        if (parsedSection && parsedSection.body.trim().length > 0) {
          proseSectionCount += 1
        }
      }

      // Confirm only when deleting would remove non-empty Draft prose; unlinked nodes and empty stubs delete immediately.
      if (proseSectionCount > 0) {
        setPendingDeleteSection({
          nodeId,
          title: target.title.trim() || "Untitled section",
          descendantCount: toRemove.size - 1,
          proseSectionCount,
        })
        return
      }

      void executeDeleteNode(nodeId)
    },
    [executeDeleteNode, sectionByNodeId]
  )

  const handleCancelDeleteNode = useCallback(() => {
    if (!isDeletingSection) {
      setPendingDeleteSection(null)
    }
  }, [isDeletingSection])

  const handleConfirmDeleteNode = useCallback(async () => {
    if (!pendingDeleteSection) {
      return
    }
    await executeDeleteNode(pendingDeleteSection.nodeId)
  }, [executeDeleteNode, pendingDeleteSection])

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

      const movedNodes = moveBlueprintNodes({
        nodes: localNodesRef.current,
        movedIds: [nodeId],
        targetParentId: prevSibling.id,
      })
      // Structural indent resets manual ATX overrides so the card follows its new depth, while preserving P (`0`).
      const nextNodes = movedNodes.map(item => {
        if (item.id !== nodeId || item.headingLevel === undefined || item.headingLevel === 0) {
          return item
        }
        const updated = { ...item }
        delete updated.headingLevel
        return updated
      })
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      const parentItem = tree.getItemInstance(prevSibling.id)
      if (parentItem && !parentItem.isExpanded()) {
        parentItem.expand()
      }
      void persistAndSyncStructure(nextNodes)
    },
    [childrenById, nodeById, persistAndSyncStructure, tree]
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
      const movedNodes = moveBlueprintNodes({
        nodes: localNodesRef.current,
        movedIds: [nodeId],
        targetParentId: grandParentId,
        insertionIndex: parentIdx + 1,
      })
      const nextNodes = movedNodes.map(item => {
        if (item.id !== nodeId || item.headingLevel === undefined || item.headingLevel === 0) {
          return item
        }
        const updated = { ...item }
        delete updated.headingLevel
        return updated
      })
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      void persistAndSyncStructure(nextNodes)
    },
    [nodeById, persistAndSyncStructure]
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
    (nodeId: string, item: ItemInstance<BlueprintTreeNodeRecord>, hasChildren: boolean) => {
      setCollapsedPrompts(prev => {
        const isPromptHidden = prev.has(nodeId)
        const areChildrenCollapsed = !hasChildren || !item.isExpanded()
        const isSectionCollapsed = isPromptHidden && areChildrenCollapsed

        if (isSectionCollapsed) {
          if (hasChildren && !item.isExpanded()) {
            item.expand()
          }
          if (!prev.has(nodeId)) {
            return prev
          }
          const next = new Set(prev)
          next.delete(nodeId)
          return next
        }

        if (hasChildren && item.isExpanded()) {
          item.collapse()
        }
        setExpandedProsePreviews(prevPreview => {
          if (!prevPreview.has(nodeId)) {
            return prevPreview
          }
          const nextPreview = new Set(prevPreview)
          nextPreview.delete(nodeId)
          return nextPreview
        })
        if (prev.has(nodeId)) {
          return prev
        }
        const next = new Set(prev)
        next.add(nodeId)
        return next
      })
    },
    []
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
        tree.expandAll()
      }
      setStatusFilter(nextFilter)
    },
    [tree]
  )

  const handleSearchQueryChange = useCallback(
    (nextQuery: string) => {
      if (nextQuery.trim().length > 0) {
        tree.expandAll()
      }
      setSearchQuery(nextQuery)
    },
    [tree]
  )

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

  const handleCardDragLeave = useCallback((event: DragEvent<HTMLDivElement>, nodeId: string): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      if (dropIntentRef.current?.targetNodeId === nodeId) {
        dropIntentRef.current = null
        setDropIntent(null)
      }
    }
  }, [])

  const handleCardDrop = useCallback(
    async (event: DragEvent<HTMLDivElement>, targetNodeId: string, item: ItemInstance<BlueprintTreeNodeRecord>) => {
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

      const previousParentId = localNodesRef.current.find(node => node.id === activeDragId)?.parentId ?? null
      const result = applyBlueprintDropIntent(localNodesRef.current, activeDragId, resolvedIntent)
      if (resolvedIntent.position === "inside" && !item.isExpanded()) {
        item.expand()
      }
      if (!result.changed) {
        return
      }

      const nextParentId = result.nodes.find(node => node.id === activeDragId)?.parentId ?? null
      const nextNodes =
        nextParentId !== previousParentId
          ? result.nodes.map(node => {
              if (node.id !== activeDragId || node.headingLevel === undefined || node.headingLevel === 0) {
                return node
              }
              const updated = { ...node }
              delete updated.headingLevel
              return updated
            })
          : result.nodes

      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      await persistAndSyncStructure(nextNodes)
    },
    [persistAndSyncStructure, resetDragState]
  )

  const handleRootDragOver = useCallback((event: DragEvent<HTMLDivElement>): void => {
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
  }, [])

  const handleRootDrop = useCallback(
    async (event: DragEvent<HTMLDivElement>): Promise<void> => {
      event.preventDefault()
      event.stopPropagation()

      const activeDragId = draggingNodeIdRef.current ?? event.dataTransfer.getData(DRAG_DATA_MIME)
      resetDragState()
      if (isFilteredRef.current || !activeDragId || !canDropAtBlueprintRoot(localNodesRef.current, activeDragId)) {
        return
      }

      const movedNodes = moveBlueprintNodes({
        nodes: localNodesRef.current,
        movedIds: [activeDragId],
        targetParentId: null,
      })
      const nextNodes = movedNodes.map(node => {
        if (node.id !== activeDragId || node.headingLevel === undefined || node.headingLevel === 0) {
          return node
        }
        const updated = { ...node }
        delete updated.headingLevel
        return updated
      })
      localNodesRef.current = nextNodes
      setLocalNodes(nextNodes)
      await persistAndSyncStructure(nextNodes)
    },
    [persistAndSyncStructure, resetDragState]
  )

  const registerCardRef = useCallback((nodeId: string, el: HTMLDivElement | null) => {
    if (el) {
      cardRefs.current.set(nodeId, el)
    } else {
      cardRefs.current.delete(nodeId)
    }
  }, [])

  const registerTitleInputRef = useCallback((nodeId: string, el: HTMLInputElement | null) => {
    if (el) {
      titleInputRefs.current.set(nodeId, el)
      if (pendingFocusTitleIdRef.current === nodeId) {
        pendingFocusTitleIdRef.current = null
        el.scrollIntoView({ behavior: "smooth", block: "nearest" })
        el.focus()
        el.select()
      }
    } else {
      titleInputRefs.current.delete(nodeId)
    }
  }, [])

  const connectorById = useMemo(
    () => (isFiltered ? new Map<string, BlueprintTreeConnectorGeometry>() : computeTreeConnectors(visibleItems)),
    [isFiltered, visibleItems]
  )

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

  const filterPills = useMemo<BlueprintFilterPill[]>(() => {
    const base: BlueprintFilterPill[] = [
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
  const linkedSectionCount = useMemo(
    () => article.sectionGutter.filter(item => item.startLine !== null).length,
    [article.sectionGutter]
  )
  const showOrderSyncAction = !article.orderMatchesDraft && localNodes.length > 0
  const activeFilterMeta = filterPills.find(pill => pill.id === statusFilter) ?? null
  const showRootUnnestZone =
    !isFiltered && draggingNodeId !== null && canDropAtBlueprintRoot(localNodes, draggingNodeId)

  return {
    tree,
    localNodes,
    localThesis,
    visibleItems,
    isFiltered,
    statusFilter,
    searchQuery,
    filterPills,
    activeFilterMeta,
    collapsedPrompts,
    expandedProsePreviews,
    clearedJumpNonce,
    draggingNodeId,
    dropIntent,
    isRootDropOver,
    setIsRootDropOver,
    hasUnsavedText,
    lastSaveFailed,
    revisionConflict,
    pendingDeleteSection,
    isDeletingSection,
    childrenById,
    nodeById,
    gutterByNodeId,
    sectionByNodeId,
    pendingProposalByNodeId,
    connectorById,
    generatableCount,
    linkedSectionCount,
    showOrderSyncAction,
    showRootUnnestZone,
    handleAddSection,
    handleTitleChange,
    handlePromptChange,
    handleHeadingLevelChange,
    handleThesisChange,
    handleDeleteNode,
    handleCancelDeleteNode,
    handleConfirmDeleteNode,
    handleKeepUnlinkedForRegen,
    handleIndentNode,
    handleOutdentNode,
    handleSyncOrderToDraft,
    handleResyncFromDraft,
    handleReloadLatestBlueprint,
    handleOverwriteBlueprintConflict,
    flushTextPersist,
    retryPersist,
    togglePromptCollapsed,
    handleToggleCollapseSection,
    toggleProsePreview,
    handleSelectStatusFilter,
    handleSearchQueryChange,
    handleTriggerGenerateSection,
    handleTriggerGenerateBranch,
    handleTriggerGenerateAll,
    handleTriggerSmoothTransitions,
    handleCardDragStart,
    handleCardDragOver,
    handleCardDragLeave,
    handleCardDrop,
    resetDragState,
    handleRootDragOver,
    handleRootDrop,
    registerCardRef,
    registerTitleInputRef,
  }
}
