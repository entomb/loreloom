import crypto from "node:crypto"
import type { BlueprintNode, SectionHeadingLevel } from "../../shared/domain-types.js"

/** Structured Blueprint Tree mutation operation shared across MCP tools and server services. */
export type BlueprintOperation =
  | {
      op: "add"
      id?: string
      parentId?: string | null
      title: string
      prompt?: string
      headingLevel?: SectionHeadingLevel
      order?: number
    }
  | {
      op: "update"
      nodeId: string
      title?: string
      prompt?: string
      headingLevel?: SectionHeadingLevel
    }
  | {
      op: "move"
      nodeId: string
      parentId: string | null
      order?: number
    }
  | {
      op: "remove"
      nodeId: string
      removeChildren?: boolean
    }

/** Generates a random blueprint section node ID (`sec_<8 hex chars>`). */
export function defaultGenerateNodeId(): string {
  return `sec_${crypto.randomBytes(4).toString("hex")}`
}

function normalizeSiblingOrders(nodes: BlueprintNode[]): BlueprintNode[] {
  const siblingsByParent = new Map<string | null, BlueprintNode[]>()
  for (const node of nodes) {
    const list = siblingsByParent.get(node.parentId) ?? []
    list.push(node)
    siblingsByParent.set(node.parentId, list)
  }

  for (const list of siblingsByParent.values()) {
    list.sort((a, b) => a.order - b.order)
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]
      if (item) {
        item.order = index
      }
    }
  }

  return nodes
}

function insertIntoSiblingGroup(nodes: BlueprintNode[], targetNode: BlueprintNode, desiredOrder?: number): void {
  const siblings = nodes
    .filter(item => item.parentId === targetNode.parentId && item.id !== targetNode.id)
    .toSorted((a, b) => a.order - b.order)

  const clampedIndex =
    desiredOrder === undefined ? siblings.length : Math.max(0, Math.min(desiredOrder, siblings.length))
  siblings.splice(clampedIndex, 0, targetNode)

  for (let index = 0; index < siblings.length; index += 1) {
    const sibling = siblings[index]
    if (sibling) {
      sibling.order = index
    }
  }
}

function isDescendantOf(nodes: readonly BlueprintNode[], candidateId: string, ancestorId: string): boolean {
  const parentById = new Map(nodes.map(node => [node.id, node.parentId]))
  let current: string | null = candidateId
  const visited = new Set<string>()
  while (current !== null) {
    if (current === ancestorId) {
      return true
    }
    if (visited.has(current)) {
      return false
    }
    visited.add(current)
    current = parentById.get(current) ?? null
  }
  return false
}

/** Collects `rootId` and all descendant Blueprint node IDs within `nodes`. */
export function collectSubtreeIds(nodes: readonly BlueprintNode[], rootId: string): Set<string> {
  const childrenByParent = new Map<string, string[]>()
  for (const node of nodes) {
    if (node.parentId !== null) {
      const list = childrenByParent.get(node.parentId) ?? []
      list.push(node.id)
      childrenByParent.set(node.parentId, list)
    }
  }

  const collected = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) {
      continue
    }
    for (const childId of childrenByParent.get(current) ?? []) {
      if (!collected.has(childId)) {
        collected.add(childId)
        queue.push(childId)
      }
    }
  }
  return collected
}

/**
 * Applies an ordered sequence of `add`/`update`/`move`/`remove` Blueprint Tree operations
 * immutably without mutating `initialNodes`, maintaining normalized sibling orders and acyclicity.
 */
export function applyBlueprintOperations(
  initialNodes: readonly BlueprintNode[],
  operations: readonly BlueprintOperation[]
): BlueprintNode[] {
  let nodes: BlueprintNode[] = initialNodes.map(node => ({
    ...node,
    anchor: node.anchor ? { ...node.anchor, headingPath: [...node.anchor.headingPath] } : null,
  }))

  for (const operation of operations) {
    if (operation.op === "add") {
      const id = operation.id?.trim() || defaultGenerateNodeId()
      if (nodes.some(node => node.id === id)) {
        throw new Error(`Blueprint node already exists: ${id}`)
      }
      const parentId = operation.parentId ?? null
      if (parentId !== null && !nodes.some(node => node.id === parentId)) {
        throw new Error(`Parent blueprint node not found: ${parentId}`)
      }

      const newNode: BlueprintNode = {
        id,
        parentId,
        order: 0,
        title: operation.title.trim(),
        prompt: operation.prompt ?? "",
        ...(operation.headingLevel !== undefined ? { headingLevel: operation.headingLevel } : {}),
        status: "empty",
        anchor: null,
      }
      nodes.push(newNode)
      insertIntoSiblingGroup(nodes, newNode, operation.order)
      normalizeSiblingOrders(nodes)
      continue
    }

    if (operation.op === "update") {
      const target = nodes.find(node => node.id === operation.nodeId)
      if (!target) {
        throw new Error(`Blueprint node not found: ${operation.nodeId}`)
      }
      if (operation.title !== undefined) {
        target.title = operation.title.trim()
      }
      if (operation.prompt !== undefined) {
        target.prompt = operation.prompt
      }
      if (operation.headingLevel !== undefined) {
        target.headingLevel = operation.headingLevel
      }
      continue
    }

    if (operation.op === "move") {
      const target = nodes.find(node => node.id === operation.nodeId)
      if (!target) {
        throw new Error(`Blueprint node not found: ${operation.nodeId}`)
      }
      const nextParentId = operation.parentId
      if (nextParentId !== null) {
        if (!nodes.some(node => node.id === nextParentId)) {
          throw new Error(`Target parent blueprint node not found: ${nextParentId}`)
        }
        if (nextParentId === target.id || isDescendantOf(nodes, nextParentId, target.id)) {
          throw new Error(`Cannot move blueprint node ${target.id} under itself or its descendant ${nextParentId}`)
        }
      }

      target.parentId = nextParentId
      insertIntoSiblingGroup(nodes, target, operation.order)
      normalizeSiblingOrders(nodes)
      continue
    }

    if (operation.op === "remove") {
      const target = nodes.find(node => node.id === operation.nodeId)
      if (!target) {
        throw new Error(`Blueprint node not found: ${operation.nodeId}`)
      }
      const removeChildren = operation.removeChildren ?? true
      if (removeChildren) {
        const toRemove = collectSubtreeIds(nodes, target.id)
        nodes = nodes.filter(node => !toRemove.has(node.id))
      } else {
        for (const node of nodes) {
          if (node.parentId === target.id) {
            node.parentId = target.parentId
          }
        }
        nodes = nodes.filter(node => node.id !== target.id)
      }
      normalizeSiblingOrders(nodes)
    }
  }

  return nodes
}

/** Builds the ancestor-to-self heading title path for a Blueprint node. */
export function buildExpectedHeadingPathFromNodes(
  node: BlueprintNode,
  nodeMap: ReadonlyMap<string, BlueprintNode>
): string[] {
  const segments: string[] = [node.title.trim()]
  const visited = new Set<string>([node.id])
  let parentId = node.parentId
  while (parentId !== null) {
    if (visited.has(parentId)) {
      break
    }
    visited.add(parentId)
    const parent = nodeMap.get(parentId)
    if (!parent) {
      break
    }
    segments.unshift(parent.title.trim())
    parentId = parent.parentId
  }
  return segments
}

/** Computes 0-based tree nesting depth for every node in a Blueprint tree. */
export function computeDepthMap(nodes: readonly BlueprintNode[]): Map<string, number> {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const depths = new Map<string, number>()

  const getDepth = (nodeId: string, stack = new Set<string>()): number => {
    const cached = depths.get(nodeId)
    if (cached !== undefined) {
      return cached
    }
    const node = byId.get(nodeId)
    if (!node || node.parentId === null || !byId.has(node.parentId) || stack.has(nodeId)) {
      depths.set(nodeId, 0)
      return 0
    }
    stack.add(nodeId)
    const depth = getDepth(node.parentId, stack) + 1
    stack.delete(nodeId)
    depths.set(nodeId, depth)
    return depth
  }

  for (const node of nodes) {
    getDepth(node.id)
  }
  return depths
}

/** Traverses a BlueprintNode list in canonical parent->children DFS pre-order sorted by sibling `order`. */
export function orderBlueprintNodesPreOrder(nodes: readonly BlueprintNode[]): BlueprintNode[] {
  const validIds = new Set(nodes.map(node => node.id))
  const childrenByParent = new Map<string | null, BlueprintNode[]>()

  for (const node of nodes) {
    const effectiveParent = node.parentId !== null && validIds.has(node.parentId) ? node.parentId : null
    const list = childrenByParent.get(effectiveParent) ?? []
    list.push(node)
    childrenByParent.set(effectiveParent, list)
  }

  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.order - b.order)
  }

  const ordered: BlueprintNode[] = []
  const visited = new Set<string>()

  const visit = (parentId: string | null): void => {
    const siblings = childrenByParent.get(parentId) ?? []
    for (const node of siblings) {
      if (visited.has(node.id)) {
        continue
      }
      visited.add(node.id)
      ordered.push(node)
      visit(node.id)
    }
  }

  visit(null)

  // Guard against disconnected cycles so no node is ever dropped silently.
  for (const node of nodes) {
    if (!visited.has(node.id)) {
      visited.add(node.id)
      ordered.push({ ...node, parentId: null })
      visit(node.id)
    }
  }

  return ordered
}
