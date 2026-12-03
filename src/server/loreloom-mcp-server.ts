import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { Request, RequestHandler, Response } from "express"
import { z } from "zod"
import type { BlueprintNode } from "../shared/domain-types.js"
import type { ArticleStore } from "./article-store.js"
import type { ProposalStore } from "./proposal-store.js"
import { orderBlueprintNodesPreOrder, SectionReconciler } from "./section-reconciler.js"
import type { SkillsService } from "./skills-service.js"
import type { SseHub } from "./sse-hub.js"
import { readPackageVersion } from "./update-service.js"
import type { WorkspaceService } from "./workspace-service.js"

const MCP_SERVER_NAME = "loreloom"
const MCP_SERVER_VERSION = readPackageVersion()
const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/

/** Number of Loreloom MCP tools registered on every server instance. */
export const LORELOOM_MCP_TOOL_COUNT = 6

/** HTTP header carrying the canonical workspace root that fences `/api/mcp` tool calls. */
export const LORELOOM_MCP_WORKSPACE_HEADER = "x-loreloom-workspace"

export interface CreateMcpServerOptions {
  /**
   * Canonical workspace root fencing tool calls for this MCP server instance.
   * Omitted (`undefined`) only for direct in-process `InMemoryTransport` usage.
   */
  expectedWorkspaceRoot?: string
}

export interface LoreloomMcpServerOptions {
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  sectionReconciler?: SectionReconciler
  proposalStore: ProposalStore
  skillsService?: SkillsService
  sseHub?: SseHub
  authToken?: string
}

const BlueprintOperationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    id: z.string().min(1).optional(),
    parentId: z.string().min(1).nullable().optional(),
    title: z.string().min(1),
    prompt: z.string().optional(),
    order: z.number().int().min(0).optional(),
  }),
  z.object({
    op: z.literal("update"),
    nodeId: z.string().min(1),
    title: z.string().min(1).optional(),
    prompt: z.string().optional(),
  }),
  z.object({
    op: z.literal("move"),
    nodeId: z.string().min(1),
    parentId: z.string().min(1).nullable(),
    order: z.number().int().min(0).optional(),
  }),
  z.object({
    op: z.literal("remove"),
    nodeId: z.string().min(1),
    removeChildren: z.boolean().optional(),
  }),
])

export type BlueprintOperation = z.infer<typeof BlueprintOperationSchema>

function generateNodeId(): string {
  return `sec_${crypto.randomBytes(4).toString("hex")}`
}

function formatToolJson(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  }
}

function formatToolError(message: string): { isError: true; content: Array<{ type: "text"; text: string }> } {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) {
    return 0
  }
  let count = 0
  let offset = 0
  while (offset <= haystack.length) {
    const idx = haystack.indexOf(needle, offset)
    if (idx === -1) {
      break
    }
    count += 1
    offset = idx + needle.length
  }
  return count
}

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) {
    return 0
  }
  return trimmed.split(/\s+/).length
}

/**
 * Ensures `propose_section_edit` payloads always retain a leading ATX heading line.
 * When the caller already starts with an ATX heading (`## ...`), returns the exact Markdown untouched;
 * otherwise prepends the target section's heading at its anchored/tree level.
 */
function ensureSectionHeading(markdown: string, headingLevel: number, headingText: string): string {
  const firstNonEmptyLine = markdown.replaceAll("\r\n", "\n").trimStart().split("\n")[0] ?? ""
  if (ATX_HEADING_LINE_RE.test(firstNonEmptyLine)) {
    return markdown
  }

  const clampedLevel = Math.max(1, Math.min(6, headingLevel))
  const safeTitle = headingText.trim() || "Untitled section"
  const headingLine = `${"#".repeat(clampedLevel)} ${safeTitle}`
  const trimmedBody = markdown.replaceAll("\r\n", "\n").trim()
  return trimmedBody.length > 0 ? `${headingLine}\n\n${trimmedBody}` : headingLine
}

function applyBlueprintOperations(
  initialNodes: readonly BlueprintNode[],
  operations: readonly BlueprintOperation[]
): BlueprintNode[] {
  let nodes: BlueprintNode[] = initialNodes.map(node => ({
    ...node,
    anchor: node.anchor ? { ...node.anchor, headingPath: [...node.anchor.headingPath] } : null,
  }))

  for (const operation of operations) {
    if (operation.op === "add") {
      const id = operation.id?.trim() || generateNodeId()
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

/**
 * Local Model Context Protocol server exposing Loreloom's 6 blueprint, edit-proposal, and skill tools
 * to OpenCode over loopback Streamable HTTP protected by an ephemeral Bearer token.
 * Keeps user workspaces 100% free of `.opencode/` config files and routes every prose edit
 * through `ProposalStore` rather than silently overwriting `.md` files.
 */
export class LoreloomMcpServer {
  private readonly workspaceService: WorkspaceService
  private readonly articleStore: ArticleStore
  private readonly sectionReconciler: SectionReconciler
  private readonly proposalStore: ProposalStore
  private readonly skillsService: SkillsService | null
  private readonly sseHub: SseHub | null
  private readonly authToken: string
  private readonly activeTransports = new Set<StreamableHTTPServerTransport>()

  constructor(options: LoreloomMcpServerOptions) {
    this.workspaceService = options.workspaceService
    this.articleStore = options.articleStore
    this.sectionReconciler = options.sectionReconciler ?? new SectionReconciler()
    this.proposalStore = options.proposalStore
    this.skillsService = options.skillsService ?? null
    this.sseHub = options.sseHub ?? null
    this.authToken = options.authToken ?? crypto.randomBytes(32).toString("hex")
  }

  /** Returns the per-server ephemeral Bearer token required by `/api/mcp`. */
  getAuthToken(): string {
    return this.authToken
  }

  /** Validates an `Authorization: Bearer <token>` header in constant time. */
  isAuthorized(authorizationHeader: string | undefined): boolean {
    if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
      return false
    }
    const provided = authorizationHeader.slice("Bearer ".length).trim()
    const expectedBuf = Buffer.from(this.authToken, "utf8")
    const providedBuf = Buffer.from(provided, "utf8")
    if (expectedBuf.length !== providedBuf.length) {
      return false
    }
    return crypto.timingSafeEqual(expectedBuf, providedBuf)
  }

  /**
   * Builds a configured `McpServer` instance with all 6 Loreloom tools registered.
   * Suitable for both per-request Streamable HTTP transport and `InMemoryTransport` tests.
   */
  createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
    const { expectedWorkspaceRoot } = options
    const server = new McpServer({
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    })

    server.registerTool(
      "get_blueprint",
      {
        title: "Get Article Blueprint",
        description:
          "Returns an article's thesis, title, preamble, attached contextPaths, resolved Markdown context files, and the full ordered BlueprintNode tree with sync statuses and (by default, includeProse: true) every section's current Markdown prose and word count in one call.",
        inputSchema: {
          articlePath: z.string().min(1).describe("Workspace-relative POSIX path to the article Markdown file."),
          includeProse: z
            .boolean()
            .optional()
            .describe(
              "When true (default), includes article preamble and each section's current Markdown, body prose, headingText, and wordCount. Set false for an outline-only read."
            ),
        },
      },
      async ({ articlePath, includeProse }) => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          const result = await this.handleGetBlueprint(articlePath, includeProse ?? true)
          return formatToolJson(result)
        } catch (error) {
          return formatToolError(getErrorMessage(error))
        }
      }
    )

    server.registerTool(
      "update_blueprint",
      {
        title: "Update Article Blueprint",
        description:
          "Atomically adds, updates (title/prompt), moves (nests/reorders), or removes nodes in an article's Blueprint Tree and optionally updates the article thesis.",
        inputSchema: {
          articlePath: z.string().min(1).describe("Workspace-relative POSIX path to the article Markdown file."),
          thesis: z.string().optional().describe("Optional updated article thesis or angle."),
          operations: z
            .array(BlueprintOperationSchema)
            .describe("Ordered list of add/update/move/remove blueprint operations."),
        },
      },
      async ({ articlePath, thesis, operations }) => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          const result = await this.handleUpdateBlueprint(articlePath, operations, thesis)
          return formatToolJson(result)
        } catch (error) {
          return formatToolError(getErrorMessage(error))
        }
      }
    )

    server.registerTool(
      "get_section",
      {
        title: "Get Blueprint Section",
        description:
          "Returns a blueprint node's metadata (title, prompt, status, parent/sibling/child titles) and its current Markdown section prose from disk.",
        inputSchema: {
          articlePath: z.string().min(1).describe("Workspace-relative POSIX path to the article Markdown file."),
          nodeId: z.string().min(1).describe("Target BlueprintNode ID (e.g. sec_8f3a12)."),
        },
      },
      async ({ articlePath, nodeId }) => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          const result = await this.handleGetSection(articlePath, nodeId)
          return formatToolJson(result)
        } catch (error) {
          return formatToolError(getErrorMessage(error))
        }
      }
    )

    server.registerTool(
      "propose_section_edit",
      {
        title: "Propose Section Edit",
        description:
          "Creates a pending EditProposal scoped to a BlueprintNode without overwriting the saved Markdown file. The writer reviews and accepts or rejects the diff.",
        inputSchema: {
          articlePath: z.string().min(1).describe("Workspace-relative POSIX path to the article Markdown file."),
          nodeId: z.string().min(1).describe("Target BlueprintNode ID to draft or revise."),
          markdown: z
            .string()
            .describe("Complete proposed Markdown for this section (including its heading line and body prose)."),
          rationale: z.string().min(1).describe("Short explanation of why this edit improves or fulfills the section."),
        },
      },
      async args => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          const result = await this.handleProposeSectionEdit(args)
          return formatToolJson(result)
        } catch (error) {
          return formatToolError(getErrorMessage(error))
        }
      }
    )

    server.registerTool(
      "propose_selection_edit",
      {
        title: "Propose Selection Edit",
        description:
          "Creates a pending EditProposal replacing an exact passage in the article Markdown file without overwriting disk. Validates that originalText exists in the file.",
        inputSchema: {
          articlePath: z.string().min(1).describe("Workspace-relative POSIX path to the article Markdown file."),
          originalText: z.string().min(1).describe("Exact verbatim passage currently present in the article file."),
          replacementText: z.string().describe("Proposed replacement text for the passage."),
          rationale: z.string().min(1).describe("Short explanation of why this replacement improves the passage."),
        },
      },
      async args => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          const result = await this.handleProposeSelectionEdit(args)
          return formatToolJson(result)
        } catch (error) {
          return formatToolError(getErrorMessage(error))
        }
      }
    )

    server.registerTool(
      "read_skill",
      {
        title: "Read Active Skill",
        description:
          "Returns the full SKILL.md instructions for a currently enabled Loreloom writing skill. Only skills enabled in Settings -> Skills can be read.",
        inputSchema: {
          skillId: z.string().min(1).describe("Enabled skill ID listed in <loreloom_active_skills>."),
        },
      },
      async ({ skillId }) => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          const result = await this.handleReadSkill(skillId)
          return formatToolJson(result)
        } catch (error) {
          return formatToolError(getErrorMessage(error))
        }
      }
    )

    return server
  }

  /**
   * Returns a stateless Express handler for `/api/mcp` enforcing ephemeral Bearer auth
   * and delegating MCP JSON-RPC requests through `StreamableHTTPServerTransport`.
   */
  createExpressHandler(): RequestHandler {
    return (req: Request, res: Response): void => {
      if (!this.isAuthorized(req.headers.authorization)) {
        res.status(401).json({ error: "Unauthorized MCP request" })
        return
      }

      void this.handleStreamableHttpRequest(req, res)
    }
  }

  /** Closes any active MCP transports cleanly during server shutdown. */
  async close(): Promise<void> {
    const closing = [...this.activeTransports].map(transport => transport.close().catch(() => undefined))
    this.activeTransports.clear()
    await Promise.all(closing)
  }

  private assertWorkspaceFence(expectedWorkspaceRoot: string | undefined): void {
    if (expectedWorkspaceRoot === undefined) {
      return
    }
    if (!expectedWorkspaceRoot) {
      throw new Error("Missing X-Loreloom-Workspace header: MCP tool calls must target the active Loreloom workspace.")
    }
    const currentRealRoot = this.workspaceService.getRealRoot()
    if (!currentRealRoot || expectedWorkspaceRoot !== currentRealRoot) {
      throw new Error(
        "Workspace mismatch: MCP tool call targets a different workspace than the one currently open in Loreloom."
      )
    }
  }

  private async handleStreamableHttpRequest(req: Request, res: Response): Promise<void> {
    const rawWorkspaceHeader = req.headers[LORELOOM_MCP_WORKSPACE_HEADER]
    const headerValue = Array.isArray(rawWorkspaceHeader) ? rawWorkspaceHeader[0] : rawWorkspaceHeader
    const trimmedHeader = typeof headerValue === "string" ? headerValue.trim() : ""
    const expectedWorkspaceRoot = trimmedHeader
      ? await fs.realpath(trimmedHeader).catch(() => path.resolve(trimmedHeader))
      : ""

    const server = this.createMcpServer({ expectedWorkspaceRoot })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    this.activeTransports.add(transport)

    let cleanedUp = false
    const cleanup = (): void => {
      if (cleanedUp) {
        return
      }
      cleanedUp = true
      this.activeTransports.delete(transport)
      void transport.close().catch(() => undefined)
      void server.close().catch(() => undefined)
    }

    res.on("close", cleanup)
    res.on("finish", cleanup)

    try {
      await server.connect(transport)
      const parsedBody = req.method === "POST" ? req.body : undefined
      await transport.handleRequest(req, res, parsedBody)
    } catch (error) {
      cleanup()
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: getErrorMessage(error),
          },
          id: null,
        })
      }
    }
  }

  private async handleGetBlueprint(articlePath: string, includeProse = true) {
    const article = await this.articleStore.getSidecar(articlePath)
    const gutterByNodeId = new Map(article.sectionGutter.map(item => [item.nodeId, item]))
    const orderedNodes = orderBlueprintNodesPreOrder(article.sidecar.nodes)

    // Parse preamble once when returning full prose so callers can read the entire article in a single tool call.
    let preamble: string | undefined = undefined
    if (includeProse) {
      const file = await this.workspaceService.readFile(article.sidecar.filePath)
      preamble = this.sectionReconciler.parseMarkdownSections(file.content).preamble
    }

    return {
      articlePath: article.sidecar.filePath,
      articleId: article.sidecar.articleId || null,
      articleTitle: article.articleTitle,
      thesis: article.sidecar.thesis,
      ...(includeProse ? { preamble: preamble ?? "" } : {}),
      contextPaths: article.sidecar.contextPaths,
      resolvedContextFiles: article.resolvedContextFiles,
      orderMatchesDraft: article.orderMatchesDraft,
      nodes: orderedNodes.map(node => {
        const gutter = gutterByNodeId.get(node.id)
        const matchedSection =
          gutter && gutter.sectionIndex !== null ? (article.sections[gutter.sectionIndex] ?? null) : null
        const baseNode = {
          id: node.id,
          parentId: node.parentId,
          order: node.order,
          depth: gutter?.depth ?? 0,
          headingLevel: gutter?.headingLevel ?? matchedSection?.headingLevel ?? node.anchor?.headingLevel ?? 2,
          title: node.title,
          prompt: node.prompt,
          status: node.status,
          startLine: gutter?.startLine ?? matchedSection?.startLine ?? null,
          endLine: gutter?.endLine ?? matchedSection?.endLine ?? null,
        }

        if (!includeProse) {
          return baseNode
        }

        const body = matchedSection?.body ?? ""
        return {
          ...baseNode,
          headingText: matchedSection?.headingText ?? node.anchor?.headingText ?? node.title,
          markdown: matchedSection?.rawSection ?? "",
          body,
          wordCount: countWords(body),
        }
      }),
    }
  }

  private async handleUpdateBlueprint(articlePath: string, operations: BlueprintOperation[], thesis?: string) {
    const current = await this.articleStore.getSidecar(articlePath)
    const nextNodes = applyBlueprintOperations(current.sidecar.nodes, operations)
    const updated = await this.articleStore.updateBlueprint(current.sidecar.filePath, nextNodes, thesis)

    // ArticleStore.updateBlueprint already broadcasts `article:updated` when constructed with sseHub.
    // Broadcast here only if this MCP server received an explicit sseHub and the sidecar wasn't already covered.
    if (this.sseHub && !updated.sidecar.updatedAt) {
      this.sseHub.broadcast("article:updated", {
        articleId: updated.sidecar.articleId,
        filePath: updated.sidecar.filePath,
        updatedAt: new Date().toISOString(),
      })
    }

    return {
      articlePath: updated.sidecar.filePath,
      articleId: updated.sidecar.articleId,
      thesis: updated.sidecar.thesis,
      appliedOperations: operations.length,
      orderMatchesDraft: updated.orderMatchesDraft,
      nodes: updated.sidecar.nodes.map(node => ({
        id: node.id,
        parentId: node.parentId,
        order: node.order,
        title: node.title,
        prompt: node.prompt,
        status: node.status,
      })),
    }
  }

  private async handleGetSection(articlePath: string, nodeId: string) {
    const article = await this.articleStore.getSidecar(articlePath)
    const node = article.sidecar.nodes.find(item => item.id === nodeId)
    if (!node) {
      throw new Error(`Blueprint node not found: ${nodeId}`)
    }

    const parent =
      node.parentId === null ? null : (article.sidecar.nodes.find(item => item.id === node.parentId) ?? null)
    const siblings = article.sidecar.nodes
      .filter(item => item.parentId === node.parentId)
      .toSorted((a, b) => a.order - b.order)
      .map(item => ({
        id: item.id,
        title: item.title,
        order: item.order,
        status: item.status,
        isCurrent: item.id === node.id,
      }))
    const children = article.sidecar.nodes
      .filter(item => item.parentId === node.id)
      .toSorted((a, b) => a.order - b.order)
      .map(item => ({
        id: item.id,
        title: item.title,
        order: item.order,
        status: item.status,
      }))

    const gutterItem = article.sectionGutter.find(item => item.nodeId === node.id) ?? null
    let matchedSection =
      gutterItem && gutterItem.sectionIndex !== null ? (article.sections[gutterItem.sectionIndex] ?? null) : null

    if (!matchedSection) {
      const file = await this.workspaceService.readFile(article.sidecar.filePath)
      const reconciled = this.sectionReconciler.reconcile(article.sidecar.nodes, file.content)
      const fallbackIdx = reconciled.nodeToSectionIndex[node.id]
      matchedSection = fallbackIdx !== undefined ? (reconciled.parsed.sections[fallbackIdx] ?? null) : null
    }

    return {
      articlePath: article.sidecar.filePath,
      nodeId: node.id,
      title: node.title,
      prompt: node.prompt,
      status: node.status,
      headingLevel: gutterItem?.headingLevel ?? matchedSection?.headingLevel ?? node.anchor?.headingLevel ?? 2,
      parent: parent ? { id: parent.id, title: parent.title, status: parent.status } : null,
      siblings,
      children,
      markdown: matchedSection?.rawSection ?? "",
      body: matchedSection?.body ?? "",
      startLine: matchedSection?.startLine ?? null,
      endLine: matchedSection?.endLine ?? null,
    }
  }

  private async handleProposeSectionEdit(params: {
    articlePath: string
    nodeId: string
    markdown: string
    rationale: string
  }) {
    const { articlePath, nodeId, markdown, rationale } = params
    const article = await this.articleStore.ensureSidecar(articlePath)
    const node = article.sidecar.nodes.find(item => item.id === nodeId)
    if (!node) {
      throw new Error(`Blueprint node not found: ${nodeId}`)
    }

    const gutterItem = article.sectionGutter.find(item => item.nodeId === node.id) ?? null
    const matchedSection =
      gutterItem && gutterItem.sectionIndex !== null ? (article.sections[gutterItem.sectionIndex] ?? null) : null
    const originalText = matchedSection?.rawSection ?? ""
    const targetHeadingLevel =
      gutterItem?.headingLevel ?? matchedSection?.headingLevel ?? node.anchor?.headingLevel ?? 2
    const targetHeadingText =
      matchedSection?.headingText || node.title || node.anchor?.headingText || "Untitled section"
    const proposedText = ensureSectionHeading(markdown, targetHeadingLevel, targetHeadingText)

    const proposal = await this.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: article.sidecar.filePath,
      kind: "section",
      nodeId: node.id,
      originalText,
      proposedText,
      rationale,
    })

    return {
      proposalId: proposal.id,
      status: proposal.status,
      kind: proposal.kind,
      articleId: proposal.articleId,
      articlePath: article.sidecar.filePath,
      nodeId: node.id,
      nodeTitle: node.title,
      rationale: proposal.rationale,
      summary: `Created pending section proposal ${proposal.id} for "${node.title}" (${node.id}). Awaiting writer review — disk file was not modified.`,
    }
  }

  private async handleProposeSelectionEdit(params: {
    articlePath: string
    originalText: string
    replacementText: string
    rationale: string
  }) {
    const { articlePath, originalText, replacementText, rationale } = params
    const file = await this.workspaceService.readFile(articlePath)
    let matchCount = countOccurrences(file.content, originalText)
    // Match ProposalStore's CRLF fallback when an LF selection targets a CRLF file on disk.
    if (matchCount === 0 && file.content.includes("\r\n") && !originalText.includes("\r\n")) {
      matchCount = countOccurrences(file.content, originalText.replaceAll("\n", "\r\n"))
    }
    if (matchCount === 0) {
      throw new Error(
        `originalText was not found verbatim in ${file.path}. Read the article file and pass the exact text to replace.`
      )
    }

    const article = await this.articleStore.ensureSidecar(file.path)
    const proposal = await this.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: article.sidecar.filePath,
      kind: "selection",
      nodeId: null,
      originalText,
      proposedText: replacementText,
      rationale,
    })

    return {
      proposalId: proposal.id,
      status: proposal.status,
      kind: proposal.kind,
      articleId: proposal.articleId,
      articlePath: article.sidecar.filePath,
      matchCount,
      rationale: proposal.rationale,
      summary: `Created pending selection proposal ${proposal.id} (${matchCount} match${matchCount === 1 ? "" : "es"} in ${article.sidecar.filePath}). Awaiting writer review — disk file was not modified.`,
    }
  }

  private async handleReadSkill(skillId: string) {
    if (!this.skillsService) {
      throw new Error("Skills service is not configured on this Loreloom server.")
    }
    const { skill, content } = await this.skillsService.readEnabledSkill(skillId)
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: skill.source,
      content,
    }
  }
}
