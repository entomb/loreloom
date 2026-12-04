import crypto from "node:crypto"
import type {
  BlueprintNode,
  NodeStatus,
  ParsedMarkdownSection,
  SectionAnchor,
  SectionGutterItem,
} from "../shared/domain-types.js"

/** Parsed structural view of a plain Markdown article. */
export interface ParsedMarkdownDocument {
  /** Top-level `# H1` article title text (without `# `), or null if absent. */
  title: string | null
  /** Exact raw `# H1` line from the file when a single top H1 title was detected. */
  rawTitleLine: string | null
  /** 1-based line number of the top `# H1` title line, or null if absent. */
  titleLine: number | null
  /** Trimmed prose appearing before the first section heading (excluding the top `# H1` line). */
  preamble: string
  /** Exact raw block before the first section heading (preserves H1 + preamble verbatim on reorder). */
  rawHeaderBlock: string
  /** Ordered heading sections (`H2`–`H6`, or `H1`–`H6` when multiple H1 headings exist). */
  sections: ParsedMarkdownSection[]
  /** Predominant newline sequence in the source file. */
  lineEnding: "\n" | "\r\n"
  /** Whether the original input ended with a trailing newline. */
  trailingNewline: boolean
  /** Whether the original input started with a UTF-8 BOM (`\uFEFF`). */
  hasBom: boolean
}

/** Structured Blueprint Tree mutation operation shared across MCP tools and server services. */
export type BlueprintOperation =
  | {
      op: "add"
      id?: string
      parentId?: string | null
      title: string
      prompt?: string
      order?: number
    }
  | {
      op: "update"
      nodeId: string
      title?: string
      prompt?: string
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

interface RawHeading {
  lineIndex: number
  level: number
  text: string
}

interface ActiveFence {
  char: "`" | "~"
  length: number
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
const TRAILING_HASHES_RE = /[ \t]+#+[ \t]*$/
const FRONT_MATTER_OPEN_RE = /^---[ \t]*$/
const FRONT_MATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/

/** Canonical single-line ATX heading regex shared across section extraction and proposal helpers. */
export const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/

const BODY_SIMILARITY_THRESHOLD = 0.55
const HEADING_SIMILARITY_THRESHOLD = 0.6

function defaultGenerateNodeId(): string {
  return `sec_${crypto.randomBytes(4).toString("hex")}`
}

/** Extracts the leading ATX heading text from a Markdown section block, or null if absent. */
export function extractLeadingHeadingText(markdown: string): string | null {
  const withoutBom = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown
  const firstLine = withoutBom.replaceAll("\r\n", "\n").trimStart().split("\n")[0] ?? ""
  const match = ATX_HEADING_LINE_RE.exec(firstLine)
  if (!match?.[1]) {
    return null
  }
  const heading = match[1].trim()
  return heading.length > 0 ? heading : null
}

/**
 * Ensures proposed section Markdown always retains a leading ATX heading line.
 * Preserves existing leading ATX headings untouched; otherwise prepends the target heading.
 */
export function ensureSectionHeading(markdown: string, headingLevel: number, headingText: string): string {
  const withoutBom = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown
  const firstNonEmptyLine = withoutBom.replaceAll("\r\n", "\n").trimStart().split("\n")[0] ?? ""
  if (ATX_HEADING_LINE_RE.test(firstNonEmptyLine)) {
    return markdown
  }

  const clampedLevel = Math.max(1, Math.min(6, headingLevel))
  const safeTitle = headingText.trim() || "Untitled section"
  const headingLine = `${"#".repeat(clampedLevel)} ${safeTitle}`
  const trimmedBody = withoutBom.replaceAll("\r\n", "\n").trim()
  return trimmedBody.length > 0 ? `${headingLine}\n\n${trimmedBody}` : headingLine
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

function collectSubtreeIds(nodes: readonly BlueprintNode[], rootId: string): Set<string> {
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

function computeBaseHeadingLevel(parsed: ParsedMarkdownDocument): number {
  if (parsed.title === null && parsed.sections.some(section => section.headingLevel === 1)) {
    return 1
  }
  return 2
}

function detectLeadingFrontMatterEndLine(lines: readonly string[]): number {
  if (lines.length < 2 || !FRONT_MATTER_OPEN_RE.test(lines[0] ?? "")) {
    return -1
  }
  for (let index = 1; index < lines.length; index += 1) {
    if (FRONT_MATTER_CLOSE_RE.test(lines[index] ?? "")) {
      return index
    }
  }
  return -1
}

function advanceHtmlCommentState(line: string, currentlyInComment: boolean): boolean {
  let inComment = currentlyInComment
  let cursor = 0
  while (cursor < line.length) {
    if (inComment) {
      const endIdx = line.indexOf("-->", cursor)
      if (endIdx === -1) {
        return true
      }
      inComment = false
      cursor = endIdx + 3
    } else {
      const startIdx = line.indexOf("<!--", cursor)
      if (startIdx === -1) {
        return false
      }
      const endIdx = line.indexOf("-->", startIdx + 4)
      if (endIdx === -1) {
        return true
      }
      cursor = endIdx + 3
    }
  }
  return inComment
}

/** Normalizes section body prose so minor line-ending or trailing-whitespace edits do not break hashes. */
export function normalizeSectionBody(body: string): string {
  const normalizedLines = body
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map(line => line.replace(/[ \t]+$/, ""))
  return normalizedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/** Computes a deterministic SHA-256 hex digest of a normalized section body. */
export function hashSectionBody(body: string): string {
  return crypto.createHash("sha256").update(normalizeSectionBody(body), "utf8").digest("hex")
}

const EMPTY_BODY_HASH = hashSectionBody("")

function stripClosingHashes(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  if (!trimmed) {
    return ""
  }
  if (/^#+$/.test(trimmed)) {
    return ""
  }
  return trimmed.replace(TRAILING_HASHES_RE, "").trim()
}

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

function rewriteHeadingLevel(rawSection: string, targetLevel: number): string {
  const clamped = Math.max(1, Math.min(6, targetLevel))
  const newlineIndex = rawSection.indexOf("\n")
  const firstLine = newlineIndex === -1 ? rawSection : rawSection.slice(0, newlineIndex)
  const rest = newlineIndex === -1 ? "" : rawSection.slice(newlineIndex)
  const replaced = firstLine.replace(/^( {0,3})#{1,6}([ \t]+)/, `$1${"#".repeat(clamped)}$2`)
  return `${replaced}${rest}`
}

function buildExpectedHeadingPathFromNodes(node: BlueprintNode, nodeMap: ReadonlyMap<string, BlueprintNode>): string[] {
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

function computeDepthMap(nodes: readonly BlueprintNode[]): Map<string, number> {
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
    const hasBom = markdown.startsWith("\uFEFF")
    const withoutBom = hasBom ? markdown.slice(1) : markdown
    const lineEnding: "\n" | "\r\n" = withoutBom.includes("\r\n") ? "\r\n" : "\n"
    const trailingNewline = withoutBom.endsWith("\n")
    const normalized = withoutBom.replaceAll("\r\n", "\n")

    if (normalized.length === 0) {
      return {
        title: null,
        rawTitleLine: null,
        titleLine: null,
        preamble: "",
        rawHeaderBlock: "",
        sections: [],
        lineEnding,
        trailingNewline: false,
        hasBom,
      }
    }

    const lines = normalized.split("\n")
    // Strip the artificial empty element created after a trailing newline so line numbers stay accurate.
    if (trailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop()
    }

    // Preserve user-authored YAML front matter verbatim without parsing `#` YAML comments as headings.
    const frontMatterEndLine = detectLeadingFrontMatterEndLine(lines)
    const contentStartLine = frontMatterEndLine >= 0 ? frontMatterEndLine + 1 : 0

    const rawHeadings: RawHeading[] = []
    let activeFence: ActiveFence | null = null
    let inHtmlComment = false

    for (let index = contentStartLine; index < lines.length; index += 1) {
      const line = lines[index] ?? ""

      if (activeFence !== null) {
        const closeMatch = FENCE_CLOSE_RE.exec(line)
        if (closeMatch) {
          const fenceToken = closeMatch[1] ?? ""
          if (fenceToken[0] === activeFence.char && fenceToken.length >= activeFence.length) {
            activeFence = null
          }
        }
        continue
      }

      if (inHtmlComment) {
        inHtmlComment = advanceHtmlCommentState(line, true)
        continue
      }

      const openMatch = FENCE_OPEN_RE.exec(line)
      if (openMatch) {
        const fenceToken = openMatch[1] ?? ""
        const infoString = openMatch[2] ?? ""
        const fenceChar = fenceToken[0] === "~" ? "~" : "`"
        // CommonMark: backtick fence info strings cannot contain backticks (avoids inline ```code```).
        if (fenceChar === "~" || !infoString.includes("`")) {
          activeFence = { char: fenceChar, length: fenceToken.length }
          continue
        }
      }

      const headingMatch = ATX_HEADING_RE.exec(line)
      if (headingMatch) {
        const hashes = headingMatch[1] ?? ""
        const text = stripClosingHashes(headingMatch[2] ?? "")
        if (text) {
          rawHeadings.push({
            lineIndex: index,
            level: hashes.length,
            text,
          })
        }
      }

      inHtmlComment = advanceHtmlCommentState(line, false)
    }

    // A single top `# H1` before any non-blank prose or lower heading (after optional front matter) maps to the article title.
    const h1Headings = rawHeadings.filter(heading => heading.level === 1)
    let title: string | null = null
    let rawTitleLine: string | null = null
    let titleLine: number | null = null
    let sectionHeadings = rawHeadings

    const firstHeading = rawHeadings[0]
    if (h1Headings.length === 1 && firstHeading && firstHeading.level === 1) {
      const hasProseBeforeH1 = lines
        .slice(contentStartLine, firstHeading.lineIndex)
        .some(line => line.trim().length > 0)
      if (!hasProseBeforeH1) {
        title = firstHeading.text
        rawTitleLine = lines[firstHeading.lineIndex] ?? null
        titleLine = firstHeading.lineIndex + 1
        sectionHeadings = rawHeadings.slice(1)
      }
    }

    const firstSectionLineIndex = sectionHeadings[0]?.lineIndex ?? lines.length
    const headerSlice = lines.slice(0, firstSectionLineIndex)
    let headerEndIndex = headerSlice.length - 1
    while (headerEndIndex >= 0 && (headerSlice[headerEndIndex] ?? "").trim() === "") {
      headerEndIndex -= 1
    }
    const rawHeaderBlock = headerEndIndex >= 0 ? headerSlice.slice(0, headerEndIndex + 1).join("\n") : ""

    const preambleStartLineIndex = titleLine !== null ? titleLine : contentStartLine
    const preambleLines = lines.slice(preambleStartLineIndex, firstSectionLineIndex)
    const preamble = preambleLines.join("\n").trim()

    const sections: ParsedMarkdownSection[] = []
    const ancestorStack: Array<{ index: number; level: number; headingText: string }> = []
    const childCounts = new Map<number | null, number>()

    for (let index = 0; index < sectionHeadings.length; index += 1) {
      const current = sectionHeadings[index]
      if (!current) {
        continue
      }
      const nextLineIndex = sectionHeadings[index + 1]?.lineIndex ?? lines.length

      let lastContentLineIndex = nextLineIndex - 1
      while (lastContentLineIndex > current.lineIndex && (lines[lastContentLineIndex] ?? "").trim() === "") {
        lastContentLineIndex -= 1
      }

      const rawSection = lines.slice(current.lineIndex, lastContentLineIndex + 1).join("\n")

      const bodyLines = lines.slice(current.lineIndex + 1, lastContentLineIndex + 1)
      let firstBodyLine = 0
      while (firstBodyLine < bodyLines.length && (bodyLines[firstBodyLine] ?? "").trim() === "") {
        firstBodyLine += 1
      }
      const body = bodyLines.slice(firstBodyLine).join("\n")

      while (ancestorStack.length > 0) {
        const top = ancestorStack[ancestorStack.length - 1]
        if (!top || top.level < current.level) {
          break
        }
        ancestorStack.pop()
      }

      const parent = ancestorStack.length > 0 ? (ancestorStack[ancestorStack.length - 1] ?? null) : null
      const parentIndex = parent ? parent.index : null
      const order = childCounts.get(parentIndex) ?? 0
      childCounts.set(parentIndex, order + 1)

      const headingPath = [...ancestorStack.map(entry => entry.headingText), current.text]

      sections.push({
        headingText: current.text,
        headingLevel: current.level,
        headingPath,
        parentIndex,
        order,
        body,
        rawSection,
        startLine: current.lineIndex + 1,
        endLine: lastContentLineIndex + 1,
        contentHash: hashSectionBody(body),
      })

      ancestorStack.push({
        index,
        level: current.level,
        headingText: current.text,
      })
    }

    return {
      title,
      rawTitleLine,
      titleLine,
      preamble,
      rawHeaderBlock,
      sections,
      lineEnding,
      trailingNewline,
      hasBom,
    }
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
        node.anchor.headingLevel || Math.min(6, (existingDepths.get(node.id) ?? 0) + baseHeadingLevel)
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
      const newNode: BlueprintNode = {
        id: newId,
        parentId,
        order: section.order,
        title: section.headingText,
        prompt: "",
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
        reconciledById.set(node.id, {
          ...node,
          parentId: nextParentId,
          title: nextTitle,
          status: nextStatus,
          anchor: makeAnchor(section),
        })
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

      const targetLevel = Math.min(6, (depths.get(node.id) ?? 0) + baseLevel)
      if (targetLevel !== section.headingLevel) {
        levelAdjusted = true
        outputSections.push(rewriteHeadingLevel(section.rawSection, targetLevel))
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
    const targetLevel = Math.min(6, (depths.get(nodeId) ?? 0) + baseLevel)

    const cleanedReplacement = (
      newSectionMarkdown.startsWith("\uFEFF") ? newSectionMarkdown.slice(1) : newSectionMarkdown
    )
      .replaceAll("\r\n", "\n")
      .trim()
    const firstLine = cleanedReplacement.split("\n")[0] ?? ""
    const normalizedReplacement = ATX_HEADING_RE.test(firstLine)
      ? rewriteHeadingLevel(cleanedReplacement, targetLevel)
      : cleanedReplacement.length > 0
        ? `${"#".repeat(targetLevel)} ${targetNode.title}\n\n${cleanedReplacement}`
        : `${"#".repeat(targetLevel)} ${targetNode.title}`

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
        headingLevel: section?.headingLevel ?? Math.min(6, depth + baseLevel),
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
      const expectedLevel = Math.min(6, (depths.get(node.id) ?? 0) + baseLevel)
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
