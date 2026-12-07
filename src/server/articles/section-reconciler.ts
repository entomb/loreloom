import type {
  BlueprintNode,
  NodeStatus,
  ParsedMarkdownSection,
  SectionAnchor,
  SectionGutterItem,
  SectionHeadingLevel,
} from "../../shared/domain-types.js"
import { formatSectionMarker, isSectionHeadingLevel, parseSectionMarkerLine } from "../../shared/domain-types.js"
import {
  buildExpectedHeadingPathFromNodes,
  computeDepthMap,
  defaultGenerateNodeId,
  orderBlueprintNodesPreOrder,
} from "./blueprint-operations.js"
import type { ParsedMarkdownDocument } from "./markdown-section-parser.js"
import {
  ATX_HEADING_RE,
  computeBaseHeadingLevel,
  EMPTY_BODY_HASH,
  normalizeSectionBody,
  parseMarkdownSections,
  rewriteHeadingLevel,
} from "./markdown-section-parser.js"

export interface ReconcileOptions {
  /** Optional prior Markdown snapshot to improve Pass 2 body-similarity matching on renamed headings. */
  previousMarkdown?: string
  /** When true, adopts the Markdown document's heading nesting and section order for linked nodes. */
  adoptDraftOrder?: boolean
  /** Optional deterministic ID generator for newly discovered Markdown sections (useful in tests). */
  idGenerator?: () => string
}

/** Result returned by `SectionReconciler.reconcile(...)`. */
export interface ReconcileResult {
  nodes: BlueprintNode[]
  parsed: ParsedMarkdownDocument
  /** Mapping from BlueprintNode.id -> index in `parsed.sections` for linked nodes. */
  nodeToSectionIndex: Record<string, number>
  /** Ordered blueprint-to-draft coordinates for the Draft outline gutter. */
  sectionGutter: SectionGutterItem[]
  /** True when the reconciled nodes differ from the input `existingNodes`. */
  changed: boolean
  /** True when linked blueprint nodes match the document's current section order and heading levels. */
  orderMatchesDraft: boolean
}

const BODY_SIMILARITY_THRESHOLD = 0.55
const HEADING_SIMILARITY_THRESHOLD = 0.6

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      return false
    }
  }
  return true
}

function normalizedArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let index = 0; index < a.length; index += 1) {
    if ((a[index] ?? "").trim().toLowerCase() !== (b[index] ?? "").trim().toLowerCase()) {
      return false
    }
  }
  return true
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(token => token.length > 0)
}

function diceSimilarity(tokensA: readonly string[], tokensB: readonly string[]): number {
  if (tokensA.length === 0 || tokensB.length === 0) {
    return 0
  }
  const countsA = new Map<string, number>()
  for (const token of tokensA) {
    countsA.set(token, (countsA.get(token) ?? 0) + 1)
  }
  let intersection = 0
  for (const token of tokensB) {
    const remaining = countsA.get(token) ?? 0
    if (remaining > 0) {
      intersection += 1
      countsA.set(token, remaining - 1)
    }
  }
  return (2 * intersection) / (tokensA.length + tokensB.length)
}

function computeBodySimilarity(bodyA: string, bodyB: string): number {
  const normA = normalizeSectionBody(bodyA)
  const normB = normalizeSectionBody(bodyB)
  if (!normA || !normB) {
    return 0
  }
  if (normA === normB) {
    return 1
  }

  const linesA = normA
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean)
  const linesB = normB
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean)
  const lineScore = diceSimilarity(linesA, linesB)
  const tokenScore = diceSimilarity(tokenizeWords(normA), tokenizeWords(normB))
  return Math.max(tokenScore, lineScore * 0.6 + tokenScore * 0.4)
}

function anchorsEqual(a: SectionAnchor | null, b: SectionAnchor | null): boolean {
  if (a === b) {
    return true
  }
  if (a === null || b === null) {
    return false
  }
  return (
    a.headingText === b.headingText &&
    a.headingLevel === b.headingLevel &&
    a.contentHash === b.contentHash &&
    arraysEqual(a.headingPath, b.headingPath)
  )
}

function resolveExpectedHeadingLevel(node: BlueprintNode, depth: number, baseLevel: number): SectionHeadingLevel {
  if (node.headingLevel !== undefined && isSectionHeadingLevel(node.headingLevel)) {
    return node.headingLevel
  }
  return Math.min(6, depth + baseLevel) as SectionHeadingLevel
}

function computeParsedSectionDepth(sections: readonly ParsedMarkdownSection[], sectionIndex: number): number {
  let depth = 0
  let current = sections[sectionIndex]
  const visited = new Set<number>([sectionIndex])
  while (current && current.parentIndex !== null && !visited.has(current.parentIndex)) {
    visited.add(current.parentIndex)
    depth += 1
    current = sections[current.parentIndex]
  }
  return depth
}

function normalizeNodeHeadingLevelForDepth(
  level: number,
  depth: number,
  baseLevel: number
): SectionHeadingLevel | undefined {
  if (level === 0) {
    return 0
  }
  const defaultLevel = Math.min(6, depth + baseLevel)
  if (level !== defaultLevel && isSectionHeadingLevel(level)) {
    return level
  }
  return undefined
}

function nodeListsEqual(a: readonly BlueprintNode[], b: readonly BlueprintNode[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]
    const right = b[index]
    if (!left || !right) {
      return false
    }
    if (
      left.id !== right.id ||
      left.parentId !== right.parentId ||
      left.order !== right.order ||
      left.title !== right.title ||
      left.prompt !== right.prompt ||
      left.headingLevel !== right.headingLevel ||
      left.status !== right.status ||
      !anchorsEqual(left.anchor, right.anchor)
    ) {
      return false
    }
  }
  return true
}

function makeAnchor(section: ParsedMarkdownSection): SectionAnchor {
  return {
    headingText: section.headingText,
    headingLevel: section.headingLevel,
    headingPath: [...section.headingPath],
    contentHash: section.contentHash,
  }
}

/**
 * Pure Markdown heading-tree parser, 3-pass blueprint reconciler, deterministic section reorderer,
 * and surgical section-replacement engine with zero filesystem side effects.
 */
export class SectionReconciler {
  /**
   * Parses plain Markdown into an optional top `# H1` article title, optional preamble,
   * and an ordered hierarchy of `H2`–`H6` heading sections while ignoring `#` lines inside code fences.
   */
  parseMarkdownSections(markdown: string): ParsedMarkdownDocument {
    return parseMarkdownSections(markdown)
  }

  /**
   * Reconciles existing BlueprintNodes against a Markdown article using a 3-pass matcher:
   * Pass 1 (Exact Path / unanchored exact title), Pass 2 (Renamed Heading via contentHash & similarity),
   * Pass 3 (Positional Fallback), followed by auto-recovery for deleted (`unlinked`) and new (`empty`/`synced`) sections.
   */
  reconcile(
    existingNodes: readonly BlueprintNode[],
    markdown: string,
    options: ReconcileOptions = {}
  ): ReconcileResult {
    const parsed = this.parseMarkdownSections(markdown)
    const idGenerator = options.idGenerator ?? defaultGenerateNodeId
    const adoptDraftOrder = options.adoptDraftOrder ?? false

    const orderedExisting = orderBlueprintNodesPreOrder(existingNodes)
    const existingById = new Map(orderedExisting.map(node => [node.id, node]))
    const existingDepths = computeDepthMap(orderedExisting)

    const nodeToSection = new Map<string, number>()
    const sectionToNode = new Map<number, string>()

    const recordMatch = (nodeId: string, sectionIndex: number): void => {
      nodeToSection.set(nodeId, sectionIndex)
      sectionToNode.set(sectionIndex, nodeId)
    }

    // Pass 1a: Exact `anchor.headingPath` match, preferring matching non-empty `contentHash` on duplicate headings.
    for (const node of orderedExisting) {
      const anchor = node.anchor
      if (!anchor || nodeToSection.has(node.id) || anchor.contentHash === EMPTY_BODY_HASH) {
        continue
      }
      const exactHashIndex = parsed.sections.findIndex(
        (section, idx) =>
          !sectionToNode.has(idx) &&
          arraysEqual(anchor.headingPath, section.headingPath) &&
          section.contentHash === anchor.contentHash
      )
      if (exactHashIndex !== -1) {
        recordMatch(node.id, exactHashIndex)
      }
    }
    for (const node of orderedExisting) {
      const anchor = node.anchor
      if (!anchor || nodeToSection.has(node.id)) {
        continue
      }
      const exactIndex = parsed.sections.findIndex(
        (section, idx) => !sectionToNode.has(idx) && arraysEqual(anchor.headingPath, section.headingPath)
      )
      if (exactIndex !== -1) {
        recordMatch(node.id, exactIndex)
      }
    }
    for (const node of orderedExisting) {
      const anchor = node.anchor
      if (!anchor || nodeToSection.has(node.id) || anchor.contentHash === EMPTY_BODY_HASH) {
        continue
      }
      const normalizedHashIndex = parsed.sections.findIndex(
        (section, idx) =>
          !sectionToNode.has(idx) &&
          normalizedArraysEqual(anchor.headingPath, section.headingPath) &&
          section.contentHash === anchor.contentHash
      )
      if (normalizedHashIndex !== -1) {
        recordMatch(node.id, normalizedHashIndex)
      }
    }
    for (const node of orderedExisting) {
      const anchor = node.anchor
      if (!anchor || nodeToSection.has(node.id)) {
        continue
      }
      const normalizedIndex = parsed.sections.findIndex(
        (section, idx) => !sectionToNode.has(idx) && normalizedArraysEqual(anchor.headingPath, section.headingPath)
      )
      if (normalizedIndex !== -1) {
        recordMatch(node.id, normalizedIndex)
      }
    }

    // Pass 1b: Exact expected path / title match for newly created unanchored nodes or recovered unlinked nodes.
    for (const node of orderedExisting) {
      if (nodeToSection.has(node.id)) {
        continue
      }
      const expectedPath = buildExpectedHeadingPathFromNodes(node, existingById)
      const pathMatchIndex = parsed.sections.findIndex(
        (section, idx) => !sectionToNode.has(idx) && normalizedArraysEqual(expectedPath, section.headingPath)
      )
      if (pathMatchIndex !== -1) {
        recordMatch(node.id, pathMatchIndex)
        continue
      }

      // Fallback exact title match when the node is unanchored and parent aligns (or title is unique in unmatched sections).
      if (node.anchor === null && node.title.trim().length > 0) {
        const normalizedTitle = node.title.trim().toLowerCase()
        const matchingIndices: number[] = []
        for (let idx = 0; idx < parsed.sections.length; idx += 1) {
          if (sectionToNode.has(idx)) {
            continue
          }
          const section = parsed.sections[idx]
          if (section && section.headingText.trim().toLowerCase() === normalizedTitle) {
            matchingIndices.push(idx)
          }
        }
        if (matchingIndices.length === 1 && matchingIndices[0] !== undefined) {
          recordMatch(node.id, matchingIndices[0])
        } else if (matchingIndices.length > 1) {
          const sameParentIndex = matchingIndices.find(idx => {
            const section = parsed.sections[idx]
            if (!section) {
              return false
            }
            const resolvedParent =
              section.parentIndex !== null ? (sectionToNode.get(section.parentIndex) ?? null) : null
            return resolvedParent === node.parentId
          })
          if (sameParentIndex !== undefined) {
            recordMatch(node.id, sameParentIndex)
          }
        }
      }
    }

    // Pass 2a: Renamed Heading — exact normalized `contentHash` on non-empty bodies.
    for (const node of orderedExisting) {
      if (nodeToSection.has(node.id) || !node.anchor || node.anchor.contentHash === EMPTY_BODY_HASH) {
        continue
      }
      const candidates: number[] = []
      for (let idx = 0; idx < parsed.sections.length; idx += 1) {
        if (sectionToNode.has(idx)) {
          continue
        }
        const section = parsed.sections[idx]
        if (section && section.contentHash === node.anchor.contentHash && section.contentHash !== EMPTY_BODY_HASH) {
          candidates.push(idx)
        }
      }
      if (candidates.length === 0) {
        continue
      }
      const bestIndex = this.pickBestSectionCandidate({
        node,
        candidateIndices: candidates,
        sections: parsed.sections,
        sectionToNode,
      })
      if (bestIndex !== null) {
        recordMatch(node.id, bestIndex)
      }
    }

    // Pass 2b: Renamed Heading — strong body line/token similarity (when previousMarkdown available) or heading token similarity.
    const previousBodiesByNodeId = this.extractPreviousBodies(orderedExisting, options.previousMarkdown)
    const similarityCandidates: Array<{ nodeId: string; sectionIndex: number; score: number }> = []

    for (const node of orderedExisting) {
      if (nodeToSection.has(node.id) || !node.anchor) {
        continue
      }
      const prevBody = previousBodiesByNodeId.get(node.id) ?? null
      const anchorTokens = tokenizeWords(node.anchor.headingText || node.title)

      for (let idx = 0; idx < parsed.sections.length; idx += 1) {
        if (sectionToNode.has(idx)) {
          continue
        }
        const section = parsed.sections[idx]
        if (!section) {
          continue
        }

        let bestScore = 0
        if (prevBody && normalizeSectionBody(section.body).length > 0) {
          const bodyScore = computeBodySimilarity(prevBody, section.body)
          if (bodyScore >= BODY_SIMILARITY_THRESHOLD) {
            bestScore = Math.max(bestScore, bodyScore)
          }
        }

        const sectionHeadingTokens = tokenizeWords(section.headingText)
        const headingScore = diceSimilarity(anchorTokens, sectionHeadingTokens)
        if (headingScore >= HEADING_SIMILARITY_THRESHOLD && section.headingLevel === node.anchor.headingLevel) {
          bestScore = Math.max(bestScore, headingScore)
        }

        if (bestScore > 0) {
          const resolvedSectionParent =
            section.parentIndex !== null ? (sectionToNode.get(section.parentIndex) ?? null) : null
          const parentBonus = resolvedSectionParent === node.parentId ? 0.05 : 0
          similarityCandidates.push({
            nodeId: node.id,
            sectionIndex: idx,
            score: bestScore + parentBonus,
          })
        }
      }
    }

    similarityCandidates.sort((a, b) => b.score - a.score)
    for (const candidate of similarityCandidates) {
      if (nodeToSection.has(candidate.nodeId) || sectionToNode.has(candidate.sectionIndex)) {
        continue
      }
      recordMatch(candidate.nodeId, candidate.sectionIndex)
    }

    // Pass 3: Positional Fallback for anchored nodes with matching parent, sibling index, and heading level.
    const baseHeadingLevel = computeBaseHeadingLevel(parsed)
    const unmatchedAnchoredBySlot = new Map<string, BlueprintNode[]>()
    for (const node of orderedExisting) {
      if (nodeToSection.has(node.id) || !node.anchor) {
        continue
      }
      const expectedLevel =
        node.anchor.headingLevel ??
        resolveExpectedHeadingLevel(node, existingDepths.get(node.id) ?? 0, baseHeadingLevel)
      const slotKey = `${node.parentId ?? "__root__"}::${expectedLevel}`
      const list = unmatchedAnchoredBySlot.get(slotKey) ?? []
      list.push(node)
      unmatchedAnchoredBySlot.set(slotKey, list)
    }

    const unmatchedSectionsBySlot = new Map<string, number[]>()
    for (let idx = 0; idx < parsed.sections.length; idx += 1) {
      if (sectionToNode.has(idx)) {
        continue
      }
      const section = parsed.sections[idx]
      if (!section) {
        continue
      }
      const resolvedParent = section.parentIndex !== null ? (sectionToNode.get(section.parentIndex) ?? null) : null
      const slotKey = `${resolvedParent ?? "__root__"}::${section.headingLevel}`
      const list = unmatchedSectionsBySlot.get(slotKey) ?? []
      list.push(idx)
      unmatchedSectionsBySlot.set(slotKey, list)
    }

    for (const [slotKey, slotNodes] of unmatchedAnchoredBySlot.entries()) {
      const slotSections = unmatchedSectionsBySlot.get(slotKey) ?? []
      if (slotSections.length === 0) {
        continue
      }

      // Match single-slot positional edits strictly at the same parent, sibling index (`order`), and heading level.
      for (const node of slotNodes) {
        if (nodeToSection.has(node.id)) {
          continue
        }
        const exactPosSection = slotSections.find(idx => {
          const section = parsed.sections[idx]
          return section !== undefined && !sectionToNode.has(idx) && section.order === node.order
        })
        if (exactPosSection !== undefined) {
          recordMatch(node.id, exactPosSection)
        }
      }
    }

    // Auto-Recovery: create IDs for unmatched Markdown sections in document order so children resolve parents cleanly.
    const discoveredNodes = new Map<number, BlueprintNode>()
    for (let idx = 0; idx < parsed.sections.length; idx += 1) {
      if (sectionToNode.has(idx)) {
        continue
      }
      const section = parsed.sections[idx]
      if (!section) {
        continue
      }
      const newId = idGenerator()
      const parentId = section.parentIndex !== null ? (sectionToNode.get(section.parentIndex) ?? null) : null
      // Headings with no trimmed body start `empty` immediately so virtual and persisted reconciliation agree.
      const bodyIsEmpty = section.body.trim().length === 0 || section.contentHash === EMPTY_BODY_HASH
      const sectionDepth = computeParsedSectionDepth(parsed.sections, idx)
      const explicitHeadingLevel = normalizeNodeHeadingLevelForDepth(
        section.headingLevel,
        sectionDepth,
        baseHeadingLevel
      )
      const newNode: BlueprintNode = {
        id: newId,
        parentId,
        order: section.order,
        title: section.headingText,
        prompt: "",
        ...(explicitHeadingLevel !== undefined ? { headingLevel: explicitHeadingLevel } : {}),
        status: bodyIsEmpty ? "empty" : "synced",
        anchor: makeAnchor(section),
      }
      recordMatch(newId, idx)
      discoveredNodes.set(idx, newNode)
    }

    // Build reconciled parent/order structure while preserving deliberate Blueprint tree edits unless adoptDraftOrder is set.
    const reconciledById = new Map<string, BlueprintNode>()
    for (const node of orderedExisting) {
      const matchedIdx = nodeToSection.get(node.id)
      if (matchedIdx !== undefined) {
        const section = parsed.sections[matchedIdx]
        if (!section) {
          continue
        }
        const draftParentId = section.parentIndex !== null ? (sectionToNode.get(section.parentIndex) ?? null) : null
        const nextParentId = this.resolveMatchedParentId({
          node,
          section,
          draftParentId,
          existingById,
          adoptDraftOrder,
        })
        const nextStatus = this.computeMatchedNodeStatus(node, section)
        // Adopt `.md` heading text when the file heading changed (or on first anchor); preserve Blueprint title edits otherwise.
        const markdownHeadingChanged = node.anchor === null || node.anchor.headingText !== section.headingText
        const nextTitle = markdownHeadingChanged || node.title.trim().length === 0 ? section.headingText : node.title
        // Adopt `.md` heading level when the file changed on disk; otherwise preserve deliberate Blueprint level choices.
        const markdownLevelChanged = node.anchor !== null && section.headingLevel !== node.anchor.headingLevel
        const sectionDepth = computeParsedSectionDepth(parsed.sections, matchedIdx)
        let nextHeadingLevel = node.headingLevel
        if (markdownLevelChanged) {
          nextHeadingLevel = normalizeNodeHeadingLevelForDepth(section.headingLevel, sectionDepth, baseHeadingLevel)
        } else if (nextHeadingLevel !== undefined && nextHeadingLevel === section.headingLevel) {
          // Collapse depth-matching ATX overrides once disk agrees so sidecars stay clean.
          nextHeadingLevel = normalizeNodeHeadingLevelForDepth(section.headingLevel, sectionDepth, baseHeadingLevel)
        } else if (nextHeadingLevel === undefined) {
          if (section.headingLevel === 0 || node.anchor === null || adoptDraftOrder) {
            nextHeadingLevel = normalizeNodeHeadingLevelForDepth(section.headingLevel, sectionDepth, baseHeadingLevel)
          }
        }
        const reconciledNode: BlueprintNode = {
          ...node,
          parentId: nextParentId,
          title: nextTitle,
          status: nextStatus,
          anchor: makeAnchor(section),
        }
        if (nextHeadingLevel !== undefined) {
          reconciledNode.headingLevel = nextHeadingLevel
        } else {
          delete reconciledNode.headingLevel
        }
        reconciledById.set(node.id, reconciledNode)
      } else {
        // Previously anchored (or already unlinked) nodes missing from `.md` become `unlinked` while preserving prompt.
        // Newly planned unanchored nodes stay `empty` (or `draft`) until first written into Markdown.
        const wasLinkedToMarkdown = node.anchor !== null || node.status === "unlinked"
        const nextStatus: NodeStatus = wasLinkedToMarkdown ? "unlinked" : node.status === "draft" ? "draft" : "empty"
        reconciledById.set(node.id, {
          ...node,
          status: nextStatus,
          anchor: null,
        })
      }
    }

    for (const newNode of discoveredNodes.values()) {
      reconciledById.set(newNode.id, newNode)
    }

    // Assemble ordered sibling arrays per parentId.
    const childrenByParent = new Map<string | null, BlueprintNode[]>()
    const addChild = (parentId: string | null, node: BlueprintNode): void => {
      const list = childrenByParent.get(parentId) ?? []
      list.push(node)
      childrenByParent.set(parentId, list)
    }

    if (adoptDraftOrder) {
      // Order linked nodes strictly by document order, appending unlinked/planned nodes after linked siblings.
      for (let idx = 0; idx < parsed.sections.length; idx += 1) {
        const nodeId = sectionToNode.get(idx)
        const node = nodeId ? reconciledById.get(nodeId) : undefined
        if (node) {
          addChild(node.parentId, node)
        }
      }
      for (const existing of orderedExisting) {
        if (!nodeToSection.has(existing.id)) {
          const node = reconciledById.get(existing.id)
          if (node) {
            addChild(node.parentId, node)
          }
        }
      }
    } else {
      // Preserve existing Blueprint order first, then splice newly discovered Markdown sections into their natural slot.
      for (const existing of orderedExisting) {
        const node = reconciledById.get(existing.id)
        if (node) {
          addChild(node.parentId, node)
        }
      }

      for (const [sectionIdx, newNode] of discoveredNodes.entries()) {
        const siblings = childrenByParent.get(newNode.parentId) ?? []
        const insertAt = this.findInsertionIndexForDiscoveredSection({
          sectionIndex: sectionIdx,
          parentId: newNode.parentId,
          currentSiblings: siblings,
          sections: parsed.sections,
          sectionToNode,
        })
        siblings.splice(insertAt, 0, newNode)
        childrenByParent.set(newNode.parentId, siblings)
      }
    }

    // Normalize 0-based `order` within each sibling group and flatten in canonical DFS pre-order.
    const finalNodes: BlueprintNode[] = []
    const visited = new Set<string>()
    const validIds = new Set(reconciledById.keys())

    const emitParent = (parentId: string | null): void => {
      const siblings = childrenByParent.get(parentId) ?? []
      let siblingOrder = 0
      for (const node of siblings) {
        if (visited.has(node.id)) {
          continue
        }
        visited.add(node.id)
        const safeParentId = node.parentId !== null && validIds.has(node.parentId) ? node.parentId : null
        finalNodes.push({
          ...node,
          parentId: safeParentId,
          order: siblingOrder,
        })
        siblingOrder += 1
        emitParent(node.id)
      }
    }

    emitParent(null)

    // Safety fallback if any node had an orphaned or cyclic parentId.
    let rootTailOrder = (childrenByParent.get(null) ?? []).length
    for (const node of reconciledById.values()) {
      if (!visited.has(node.id)) {
        visited.add(node.id)
        finalNodes.push({
          ...node,
          parentId: null,
          order: rootTailOrder,
        })
        rootTailOrder += 1
        emitParent(node.id)
      }
    }

    const nodeToSectionIndex: Record<string, number> = {}
    for (const [nodeId, sectionIndex] of nodeToSection.entries()) {
      nodeToSectionIndex[nodeId] = sectionIndex
    }

    const sectionGutter = this.buildSectionGutter(finalNodes, parsed, nodeToSectionIndex)
    const orderMatchesDraft = this.computeOrderMatchesDraft(finalNodes, parsed, nodeToSectionIndex)
    const changed = !nodeListsEqual(existingNodes, finalNodes)

    return {
      nodes: finalNodes,
      parsed,
      nodeToSectionIndex,
      sectionGutter,
      changed,
      orderMatchesDraft,
    }
  }

  /**
   * Deterministically reorders matched Markdown sections to match the Blueprint tree order
   * and adjusts heading levels (`##`/`###`/`####`...) when nodes are nested or unnested,
   * while preserving the top `# H1` title, preamble, and every word of manual prose.
   */
  reorderMarkdownSections(markdown: string, orderedNodes: readonly BlueprintNode[]): string {
    const parsed = this.parseMarkdownSections(markdown)
    if (parsed.sections.length === 0 || orderedNodes.length === 0) {
      return markdown
    }

    const reconciled = this.reconcile(orderedNodes, markdown, { adoptDraftOrder: false })
    const canonicalNodes = orderBlueprintNodesPreOrder(orderedNodes)
    const depths = computeDepthMap(canonicalNodes)
    const baseLevel = computeBaseHeadingLevel(parsed)

    const emittedSectionIndices: number[] = []
    const emittedSet = new Set<number>()
    const outputSections: string[] = []
    let levelAdjusted = false

    for (const node of canonicalNodes) {
      const sectionIndex = reconciled.nodeToSectionIndex[node.id]
      if (sectionIndex === undefined || emittedSet.has(sectionIndex)) {
        continue
      }
      const section = parsed.sections[sectionIndex]
      if (!section) {
        continue
      }
      emittedSet.add(sectionIndex)
      emittedSectionIndices.push(sectionIndex)

      const targetLevel = resolveExpectedHeadingLevel(node, depths.get(node.id) ?? 0, baseLevel)
      if (targetLevel !== section.headingLevel) {
        levelAdjusted = true
        outputSections.push(rewriteHeadingLevel(section.rawSection, targetLevel, node.title))
      } else {
        outputSections.push(section.rawSection)
      }
    }

    // Preserve any unreferenced Markdown sections at the end so reordering never destroys user prose.
    for (let idx = 0; idx < parsed.sections.length; idx += 1) {
      if (emittedSet.has(idx)) {
        continue
      }
      const section = parsed.sections[idx]
      if (section) {
        emittedSectionIndices.push(idx)
        outputSections.push(section.rawSection)
      }
    }

    const orderUnchanged =
      emittedSectionIndices.length === parsed.sections.length &&
      emittedSectionIndices.every((sectionIdx, pos) => sectionIdx === pos)

    if (orderUnchanged && !levelAdjusted) {
      return markdown
    }

    const blocks: string[] = []
    if (parsed.rawHeaderBlock.length > 0) {
      blocks.push(parsed.rawHeaderBlock)
    }
    blocks.push(...outputSections)

    const joined = blocks.join("\n\n")
    const withNewline = parsed.trailingNewline || joined.length > 0 ? `${joined}\n` : joined
    const formatted = parsed.lineEnding === "\r\n" ? withNewline.replaceAll("\n", "\r\n") : withNewline
    return parsed.hasBom ? `\uFEFF${formatted}` : formatted
  }

  /**
   * Replaces a single section's Markdown content (or inserts it in blueprint order if not yet present)
   * without touching the article header, preamble, or any other section.
   */
  // oxlint-disable-next-line eslint/max-params
  replaceSectionContent(
    markdown: string,
    nodes: readonly BlueprintNode[],
    nodeId: string,
    newSectionMarkdown: string
  ): string {
    const canonicalNodes = orderBlueprintNodesPreOrder(nodes)
    const targetNode = canonicalNodes.find(node => node.id === nodeId)
    if (!targetNode) {
      throw new Error(`Blueprint node not found: ${nodeId}`)
    }

    const parsed = this.parseMarkdownSections(markdown)
    const reconciled = this.reconcile(canonicalNodes, markdown, { adoptDraftOrder: false })
    const depths = computeDepthMap(canonicalNodes)
    const baseLevel = computeBaseHeadingLevel(parsed)
    const targetLevel = resolveExpectedHeadingLevel(targetNode, depths.get(nodeId) ?? 0, baseLevel)

    const cleanedReplacement = (
      newSectionMarkdown.startsWith("\uFEFF") ? newSectionMarkdown.slice(1) : newSectionMarkdown
    )
      .replaceAll("\r\n", "\n")
      .trim()
    const firstNewline = cleanedReplacement.indexOf("\n")
    const firstLine = firstNewline === -1 ? cleanedReplacement : cleanedReplacement.slice(0, firstNewline)
    const restAfterFirstLine = firstNewline === -1 ? "" : cleanedReplacement.slice(firstNewline + 1).trim()
    let normalizedReplacement = ""
    if (targetLevel === 0) {
      if (parseSectionMarkerLine(firstLine) !== null) {
        normalizedReplacement = cleanedReplacement
      } else {
        const markerLine = formatSectionMarker(targetNode.title)
        const body = ATX_HEADING_RE.test(firstLine) ? restAfterFirstLine : cleanedReplacement
        normalizedReplacement = body.length > 0 ? `${markerLine}\n\n${body}` : markerLine
      }
    } else if (ATX_HEADING_RE.test(firstLine) || parseSectionMarkerLine(firstLine) !== null) {
      normalizedReplacement = rewriteHeadingLevel(cleanedReplacement, targetLevel, targetNode.title)
    } else {
      normalizedReplacement =
        cleanedReplacement.length > 0
          ? `${"#".repeat(targetLevel)} ${targetNode.title}\n\n${cleanedReplacement}`
          : `${"#".repeat(targetLevel)} ${targetNode.title}`
    }

    const existingSectionIndex = reconciled.nodeToSectionIndex[nodeId]
    const nextSections = parsed.sections.map(section => section.rawSection)

    if (existingSectionIndex !== undefined && existingSectionIndex < nextSections.length) {
      nextSections[existingSectionIndex] = normalizedReplacement
    } else {
      // Insert immediately after the nearest preceding mapped blueprint node, or before the nearest following one.
      const targetPos = canonicalNodes.findIndex(node => node.id === nodeId)
      let insertIndex: number | null = null
      for (let idx = targetPos - 1; idx >= 0; idx -= 1) {
        const priorNode = canonicalNodes[idx]
        if (!priorNode) {
          continue
        }
        const mappedSectionIdx = reconciled.nodeToSectionIndex[priorNode.id]
        if (mappedSectionIdx !== undefined) {
          insertIndex = mappedSectionIdx + 1
          break
        }
      }
      if (insertIndex === null) {
        for (let idx = targetPos + 1; idx < canonicalNodes.length; idx += 1) {
          const followingNode = canonicalNodes[idx]
          if (!followingNode) {
            continue
          }
          const mappedSectionIdx = reconciled.nodeToSectionIndex[followingNode.id]
          if (mappedSectionIdx !== undefined) {
            insertIndex = mappedSectionIdx
            break
          }
        }
      }
      nextSections.splice(insertIndex ?? nextSections.length, 0, normalizedReplacement)
    }

    const blocks: string[] = []
    if (parsed.rawHeaderBlock.length > 0) {
      blocks.push(parsed.rawHeaderBlock)
    }
    blocks.push(...nextSections)

    const joined = blocks.join("\n\n")
    const withNewline = joined.length > 0 ? `${joined}\n` : ""
    const formatted = parsed.lineEnding === "\r\n" ? withNewline.replaceAll("\n", "\r\n") : withNewline
    return parsed.hasBom ? `\uFEFF${formatted}` : formatted
  }

  /**
   * Removes the Markdown heading/marker and body lines for every linked Blueprint node in `removeNodeIds`
   * while preserving YAML frontmatter, the article title/preamble, line endings, BOM, and all remaining sections.
   */
  removeSectionsFromMarkdown(
    markdown: string,
    nodes: readonly BlueprintNode[],
    removeNodeIds: ReadonlySet<string>
  ): string {
    if (removeNodeIds.size === 0) {
      return markdown
    }
    const parsed = this.parseMarkdownSections(markdown)
    if (parsed.sections.length === 0) {
      return markdown
    }
    const reconciled = this.reconcile(nodes, markdown, { adoptDraftOrder: false })
    const indicesToRemove = new Set<number>()
    for (const nodeId of removeNodeIds) {
      const sectionIndex = reconciled.nodeToSectionIndex[nodeId]
      if (sectionIndex !== undefined) {
        indicesToRemove.add(sectionIndex)
      }
    }
    if (indicesToRemove.size === 0) {
      return markdown
    }

    const remainingSections = parsed.sections
      .filter((_, idx) => !indicesToRemove.has(idx))
      .map(section => section.rawSection)

    const blocks: string[] = []
    if (parsed.rawHeaderBlock.length > 0) {
      blocks.push(parsed.rawHeaderBlock)
    }
    blocks.push(...remainingSections)

    const joined = blocks.join("\n\n")
    const withNewline =
      joined.length > 0 && (parsed.trailingNewline || remainingSections.length > 0) ? `${joined}\n` : joined
    const formatted = parsed.lineEnding === "\r\n" ? withNewline.replaceAll("\n", "\r\n") : withNewline
    return parsed.hasBom ? `\uFEFF${formatted}` : formatted
  }

  /** Builds ordered Blueprint-to-Draft coordinates for the Draft outline gutter. */
  buildSectionGutter(
    nodes: readonly BlueprintNode[],
    parsed: ParsedMarkdownDocument,
    nodeToSectionIndex: Readonly<Record<string, number>>
  ): SectionGutterItem[] {
    const canonicalNodes = orderBlueprintNodesPreOrder(nodes)
    const depths = computeDepthMap(canonicalNodes)
    const byId = new Map(canonicalNodes.map(node => [node.id, node]))
    const baseLevel = computeBaseHeadingLevel(parsed)

    return canonicalNodes.map(node => {
      const depth = depths.get(node.id) ?? 0
      const mappedIndex = nodeToSectionIndex[node.id]
      const section = mappedIndex !== undefined ? (parsed.sections[mappedIndex] ?? null) : null
      return {
        nodeId: node.id,
        parentId: node.parentId,
        order: node.order,
        depth,
        title: node.title,
        status: node.status,
        headingLevel: section?.headingLevel ?? resolveExpectedHeadingLevel(node, depth, baseLevel),
        headingPath: section ? [...section.headingPath] : buildExpectedHeadingPathFromNodes(node, byId),
        startLine: section ? section.startLine : null,
        endLine: section ? section.endLine : null,
        sectionIndex: mappedIndex !== undefined ? mappedIndex : null,
      }
    })
  }

  /** Returns true when all linked blueprint nodes appear in the same order and depth as in the Markdown file. */
  computeOrderMatchesDraft(
    nodes: readonly BlueprintNode[],
    parsed: ParsedMarkdownDocument,
    nodeToSectionIndex: Readonly<Record<string, number>>
  ): boolean {
    const canonicalNodes = orderBlueprintNodesPreOrder(nodes)
    const depths = computeDepthMap(canonicalNodes)
    const baseLevel = computeBaseHeadingLevel(parsed)

    const linkedOrder: number[] = []
    for (const node of canonicalNodes) {
      const sectionIdx = nodeToSectionIndex[node.id]
      if (sectionIdx === undefined) {
        continue
      }
      const section = parsed.sections[sectionIdx]
      if (!section) {
        continue
      }
      const expectedLevel = resolveExpectedHeadingLevel(node, depths.get(node.id) ?? 0, baseLevel)
      if (section.headingLevel !== expectedLevel) {
        return false
      }
      linkedOrder.push(sectionIdx)
    }

    for (let idx = 1; idx < linkedOrder.length; idx += 1) {
      const prev = linkedOrder[idx - 1]
      const curr = linkedOrder[idx]
      if (prev !== undefined && curr !== undefined && curr < prev) {
        return false
      }
    }

    return true
  }

  private pickBestSectionCandidate(params: {
    node: BlueprintNode
    candidateIndices: readonly number[]
    sections: readonly ParsedMarkdownSection[]
    sectionToNode: ReadonlyMap<number, string>
  }): number | null {
    const { node, candidateIndices, sections, sectionToNode } = params
    if (candidateIndices.length === 0) {
      return null
    }
    if (candidateIndices.length === 1) {
      return candidateIndices[0] ?? null
    }

    let bestIdx = candidateIndices[0] ?? null
    let bestScore = -Infinity

    for (const idx of candidateIndices) {
      const section = sections[idx]
      if (!section) {
        continue
      }
      let score = 0
      const resolvedParent = section.parentIndex !== null ? (sectionToNode.get(section.parentIndex) ?? null) : null
      if (resolvedParent === node.parentId) {
        score += 4
      }
      if (node.anchor && section.headingLevel === node.anchor.headingLevel) {
        score += 2
      }
      score -= Math.abs(section.order - node.order) * 0.1
      if (score > bestScore) {
        bestScore = score
        bestIdx = idx
      }
    }

    return bestIdx
  }

  private extractPreviousBodies(
    existingNodes: readonly BlueprintNode[],
    previousMarkdown?: string
  ): Map<string, string> {
    const bodies = new Map<string, string>()
    if (!previousMarkdown) {
      return bodies
    }

    const prevParsed = this.parseMarkdownSections(previousMarkdown)
    const claimed = new Set<number>()

    for (const node of existingNodes) {
      const anchor = node.anchor
      if (!anchor) {
        continue
      }
      let idx = prevParsed.sections.findIndex(
        (section, i) => !claimed.has(i) && arraysEqual(anchor.headingPath, section.headingPath)
      )
      if (idx === -1 && anchor.contentHash !== EMPTY_BODY_HASH) {
        idx = prevParsed.sections.findIndex(
          (section, i) => !claimed.has(i) && section.contentHash === anchor.contentHash
        )
      }
      if (idx !== -1) {
        claimed.add(idx)
        const section = prevParsed.sections[idx]
        if (section) {
          bodies.set(node.id, section.body)
        }
      }
    }

    return bodies
  }

  private resolveMatchedParentId(params: {
    node: BlueprintNode
    section: ParsedMarkdownSection
    draftParentId: string | null
    existingById: ReadonlyMap<string, BlueprintNode>
    adoptDraftOrder: boolean
  }): string | null {
    const { node, section, draftParentId, existingById, adoptDraftOrder } = params
    if (adoptDraftOrder) {
      return draftParentId
    }
    if (node.anchor === null) {
      // Newly anchored node adopts its Markdown parent if not already parented in Blueprint.
      return node.parentId !== null && existingById.has(node.parentId) ? node.parentId : draftParentId
    }

    // If the Markdown heading level itself changed on disk compared to the stored anchor, adopt the new Markdown parent.
    const markdownLevelChanged = section.headingLevel !== node.anchor.headingLevel
    const markdownAncestorChanged = !arraysEqual(section.headingPath.slice(0, -1), node.anchor.headingPath.slice(0, -1))
    if (markdownLevelChanged || markdownAncestorChanged) {
      return draftParentId
    }

    // Otherwise preserve the user's Blueprint nesting so pending reorders survive reloads until synced to Draft.
    if (node.parentId !== null && existingById.has(node.parentId)) {
      return node.parentId
    }
    return null
  }

  private computeMatchedNodeStatus(node: BlueprintNode, section: ParsedMarkdownSection): NodeStatus {
    const bodyIsEmpty = section.contentHash === EMPTY_BODY_HASH
    if (bodyIsEmpty) {
      // Preserve `stale` if a writer edited the prompt of a previously written section, otherwise `empty`.
      if (node.status === "stale" && node.anchor && node.anchor.contentHash !== EMPTY_BODY_HASH) {
        return "stale"
      }
      return "empty"
    }

    // If the prompt was edited (`stale`) and prose hasn't changed since, keep `stale` until prose is updated.
    if (node.status === "stale" && node.anchor?.contentHash === section.contentHash) {
      return "stale"
    }

    if (node.status === "draft" && node.anchor?.contentHash === section.contentHash) {
      return "draft"
    }

    return "synced"
  }

  private findInsertionIndexForDiscoveredSection(params: {
    sectionIndex: number
    parentId: string | null
    currentSiblings: readonly BlueprintNode[]
    sections: readonly ParsedMarkdownSection[]
    sectionToNode: ReadonlyMap<number, string>
  }): number {
    const { sectionIndex, parentId, currentSiblings, sections, sectionToNode } = params
    const siblingIndexById = new Map(currentSiblings.map((sibling, idx) => [sibling.id, idx]))

    // Prefer inserting immediately after the nearest preceding Markdown sibling under the same parent.
    for (let idx = sectionIndex - 1; idx >= 0; idx -= 1) {
      const candidate = sections[idx]
      if (!candidate) {
        continue
      }
      const candidateParent = candidate.parentIndex !== null ? (sectionToNode.get(candidate.parentIndex) ?? null) : null
      if (candidateParent !== parentId) {
        continue
      }
      const siblingId = sectionToNode.get(idx)
      const siblingPos = siblingId ? siblingIndexById.get(siblingId) : undefined
      if (siblingPos !== undefined) {
        return siblingPos + 1
      }
    }

    // Otherwise insert before the nearest following Markdown sibling under the same parent.
    for (let idx = sectionIndex + 1; idx < sections.length; idx += 1) {
      const candidate = sections[idx]
      if (!candidate) {
        continue
      }
      const candidateParent = candidate.parentIndex !== null ? (sectionToNode.get(candidate.parentIndex) ?? null) : null
      if (candidateParent !== parentId) {
        continue
      }
      const siblingId = sectionToNode.get(idx)
      const siblingPos = siblingId ? siblingIndexById.get(siblingId) : undefined
      if (siblingPos !== undefined) {
        return siblingPos
      }
    }

    return currentSiblings.length
  }
}
