import type { BlueprintNode } from "@shared/domain-types"

// Depth 0 maps to H2; depth 4 maps to H6.
export const MAX_BLUEPRINT_DEPTH = 4
// Top 28% inserts before, bottom 28% inserts after, middle 44% nests inside as a child.
export const BLUEPRINT_DROP_EDGE_RATIO = 0.28

export type BlueprintDropPosition = "before" | "after" | "inside"

export interface BlueprintDropIntent {
  targetNodeId: string
  position: BlueprintDropPosition
  targetParentId: string | null
  insertionIndex?: number
}

export interface ComputeBlueprintDropIntentParams {
  pointerY: number
  rectTop: number
  rectHeight: number
  draggedNodeId: string
  targetNodeId: string
  nodes: readonly BlueprintNode[]
}

/** Normalizes a blueprint node list into deterministic pre-order traversal with dense sibling order indices. */
export function normalizeBlueprintTree(nodes: readonly BlueprintNode[]): BlueprintNode[] {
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

/** Builds a map from parentId (or null for root) to ordered child node IDs. */
export function buildBlueprintChildrenMap(nodes: readonly BlueprintNode[]): Map<string | null, string[]> {
  const normalized = normalizeBlueprintTree(nodes)
  const childrenMap = new Map<string | null, string[]>()

  for (const node of normalized) {
    const list = childrenMap.get(node.parentId) ?? []
    list.push(node.id)
    childrenMap.set(node.parentId, list)
  }

  return childrenMap
}

/** Returns true when candidateId equals ancestorId or descends from ancestorId. */
export function isBlueprintDescendant(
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

/** Returns zero-based tree depth (0 = H2, -1 = root container). */
export function getBlueprintNodeDepth(nodeId: string | null, byId: ReadonlyMap<string, BlueprintNode>): number {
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

/** Returns the maximum child depth below nodeId (0 for a leaf node). */
export function getBlueprintSubtreeHeight(
  nodeId: string,
  childrenById: ReadonlyMap<string | null, readonly string[]>
): number {
  const children = childrenById.get(nodeId) ?? []
  if (children.length === 0) {
    return 0
  }
  let maxChildHeight = 0
  for (const childId of children) {
    maxChildHeight = Math.max(maxChildHeight, 1 + getBlueprintSubtreeHeight(childId, childrenById))
  }
  return maxChildHeight
}

/** Counts all nested descendants below nodeId. */
export function countBlueprintDescendants(
  nodeId: string,
  childrenById: ReadonlyMap<string | null, readonly string[]>
): number {
  const children = childrenById.get(nodeId) ?? []
  let count = 0
  for (const childId of children) {
    count += 1 + countBlueprintDescendants(childId, childrenById)
  }
  return count
}

/** Moves one or more blueprint nodes to a target parent and optional sibling insertion index. */
export function moveBlueprintNodes(params: {
  nodes: readonly BlueprintNode[]
  movedIds: readonly string[]
  targetParentId: string | null
  insertionIndex?: number
}): BlueprintNode[] {
  const { nodes, movedIds, targetParentId, insertionIndex } = params
  const movedSet = new Set(movedIds)
  const normalized = normalizeBlueprintTree(nodes)
  const byId = new Map(normalized.map(node => [node.id, node]))

  const orderedMoved = movedIds.map(id => byId.get(id)).filter((node): node is BlueprintNode => node !== undefined)

  if (orderedMoved.length === 0) {
    return normalized
  }

  // Group all remaining (unmoved) siblings by parentId in current order.
  const siblingsByParent = new Map<string | null, BlueprintNode[]>()
  for (const node of normalized) {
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
    const originalTargetSiblings = normalized.filter(node => node.parentId === targetParentId)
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
 * Resolves card-level drag-and-drop intent from pointer Y within a hovered blueprint card.
 * Rejects self-drops, descendant cycles, and moves that would push any heading past H6.
 */
export function computeBlueprintDropIntent(params: ComputeBlueprintDropIntentParams): BlueprintDropIntent | null {
  const { pointerY, rectTop, rectHeight, draggedNodeId, targetNodeId, nodes } = params
  if (draggedNodeId === targetNodeId) {
    return null
  }

  const normalized = normalizeBlueprintTree(nodes)
  const byId = new Map(normalized.map(node => [node.id, node]))
  const targetNode = byId.get(targetNodeId)
  if (!byId.has(draggedNodeId) || !targetNode) {
    return null
  }

  if (isBlueprintDescendant(targetNodeId, draggedNodeId, byId)) {
    return null
  }

  const childrenMap = buildBlueprintChildrenMap(normalized)
  const subtreeHeight = getBlueprintSubtreeHeight(draggedNodeId, childrenMap)
  const ratio = Math.max(0, Math.min(1, (pointerY - rectTop) / Math.max(1, rectHeight)))

  let desiredPosition: BlueprintDropPosition = "inside"
  if (ratio < BLUEPRINT_DROP_EDGE_RATIO) {
    desiredPosition = "before"
  } else if (ratio > 1 - BLUEPRINT_DROP_EDGE_RATIO) {
    desiredPosition = "after"
  }

  const targetDepth = getBlueprintNodeDepth(targetNodeId, byId)
  const canNestInside = targetDepth + 1 + subtreeHeight <= MAX_BLUEPRINT_DEPTH
  const siblingParentDepth = getBlueprintNodeDepth(targetNode.parentId, byId)
  const canPlaceAsSibling = siblingParentDepth + 1 + subtreeHeight <= MAX_BLUEPRINT_DEPTH

  if (desiredPosition === "inside" && !canNestInside) {
    if (!canPlaceAsSibling) {
      return null
    }
    desiredPosition = ratio < 0.5 ? "before" : "after"
  }

  if (desiredPosition === "inside") {
    return {
      targetNodeId,
      position: "inside",
      targetParentId: targetNodeId,
    }
  }

  if (!canPlaceAsSibling) {
    return null
  }

  const siblings = childrenMap.get(targetNode.parentId) ?? []
  const targetSiblingIndex = siblings.indexOf(targetNodeId)
  if (targetSiblingIndex === -1) {
    return null
  }

  return {
    targetNodeId,
    position: desiredPosition,
    targetParentId: targetNode.parentId,
    insertionIndex: desiredPosition === "before" ? targetSiblingIndex : targetSiblingIndex + 1,
  }
}

/** Returns true when the structural order or parent assignment differs between two normalized trees. */
export function hasBlueprintStructureChanged(
  previous: readonly BlueprintNode[],
  next: readonly BlueprintNode[]
): boolean {
  if (previous.length !== next.length) {
    return true
  }
  for (let idx = 0; idx < previous.length; idx += 1) {
    const prevNode = previous[idx]
    const nextNode = next[idx]
    if (
      !prevNode ||
      !nextNode ||
      prevNode.id !== nextNode.id ||
      prevNode.parentId !== nextNode.parentId ||
      prevNode.order !== nextNode.order
    ) {
      return true
    }
  }
  return false
}

/** Applies a resolved BlueprintDropIntent to the tree and reports whether structure actually changed. */
export function applyBlueprintDropIntent(
  nodes: readonly BlueprintNode[],
  draggedNodeId: string,
  intent: BlueprintDropIntent
): { nodes: BlueprintNode[]; changed: boolean } {
  const normalized = normalizeBlueprintTree(nodes)
  const nextNodes = moveBlueprintNodes({
    nodes: normalized,
    movedIds: [draggedNodeId],
    targetParentId: intent.targetParentId,
    insertionIndex: intent.insertionIndex,
  })
  return {
    nodes: nextNodes,
    changed: hasBlueprintStructureChanged(normalized, nextNodes),
  }
}

/** Returns true when a dragged node is nested and eligible to be unnested back to top-level H2. */
export function canDropAtBlueprintRoot(nodes: readonly BlueprintNode[], draggedNodeId: string): boolean {
  const dragged = nodes.find(node => node.id === draggedNodeId)
  return Boolean(dragged && dragged.parentId !== null)
}
