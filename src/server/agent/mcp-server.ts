import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { Request, RequestHandler, Response } from "express"
import { z } from "zod"
import { findHelpArticle, searchHelp } from "../../shared/help.js"
import { ArticleDocumentService } from "../articles/article-document-service.js"
import type { ArticleStore } from "../articles/article-store.js"
import type { ProposalStore } from "../articles/proposal-store.js"
import type { BlueprintOperation } from "../articles/blueprint-operations.js"
import type { SectionReconciler } from "../articles/section-reconciler.js"
import type { SkillsService } from "../studio/skills-service.js"
import type { SseHub } from "../http/sse-hub.js"
import { readPackageVersion } from "../studio/update-service.js"
import type { WorkspaceService } from "../workspace/workspace-service.js"

const MCP_SERVER_NAME = "loreloom"
const MCP_SERVER_VERSION = readPackageVersion()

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
  articleDocumentService?: ArticleDocumentService
  articleStore?: ArticleStore
  sectionReconciler?: SectionReconciler
  proposalStore?: ProposalStore
  skillsService?: SkillsService
  sseHub?: SseHub
  authToken?: string
}

const sectionHeadingLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
])

const BlueprintOperationSchema: z.ZodType<BlueprintOperation> = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    id: z.string().min(1).optional(),
    parentId: z.string().min(1).nullable().optional(),
    title: z.string().min(1),
    prompt: z.string().optional(),
    headingLevel: sectionHeadingLevelSchema
      .optional()
      .describe("Optional heading level (2–6 for Markdown headings, or 0 for an untitled P text section)."),
    order: z.number().int().min(0).optional(),
  }),
  z.object({
    op: z.literal("update"),
    nodeId: z.string().min(1),
    title: z.string().min(1).optional(),
    prompt: z.string().optional(),
    headingLevel: sectionHeadingLevelSchema
      .optional()
      .describe("Optional heading level (2–6 for Markdown headings, or 0 for an untitled P text section)."),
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

export type { BlueprintOperation } from "../articles/blueprint-operations.js"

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

/**
 * Thin stateless Model Context Protocol adapter exposing Loreloom's blueprint, edit-proposal,
 * skill, and help tools over loopback Streamable HTTP protected by an ephemeral Bearer token.
 * Delegates all article, blueprint, and proposal operations directly to `ArticleDocumentService`.
 */
export class LoreloomMcpServer {
  private readonly workspaceService: WorkspaceService
  private readonly articleDocumentService: ArticleDocumentService
  private readonly skillsService: SkillsService | null
  private readonly authToken: string
  private readonly activeTransports = new Set<StreamableHTTPServerTransport>()

  constructor(options: LoreloomMcpServerOptions) {
    this.workspaceService = options.workspaceService
    if (options.articleDocumentService) {
      this.articleDocumentService = options.articleDocumentService
    } else if (options.articleStore && options.proposalStore) {
      this.articleDocumentService = new ArticleDocumentService({
        workspaceService: options.workspaceService,
        articleStore: options.articleStore,
        proposalStore: options.proposalStore,
        sectionReconciler: options.sectionReconciler,
        sseHub: options.sseHub,
      })
    } else {
      throw new Error("LoreloomMcpServer requires either articleDocumentService or (articleStore and proposalStore).")
    }
    this.skillsService = options.skillsService ?? null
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
   * Builds a configured `McpServer` instance with Loreloom's active tools registered.
   * Blueprint and section tools are omitted when the open folder is not an initialized
   * Loreloom workspace; `propose_selection_edit`, `read_skill`, and help tools remain available.
   */
  createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
    const { expectedWorkspaceRoot } = options
    const includeWorkspaceTools = this.workspaceService.isInitialized()
    const server = new McpServer({
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    })

    if (includeWorkspaceTools) {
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
            const result = await this.articleDocumentService.getBlueprintView(articlePath, includeProse ?? true)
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
            const updated = await this.articleDocumentService.applyBlueprintOperations(articlePath, operations, thesis)
            return formatToolJson({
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
                ...(node.headingLevel !== undefined ? { headingLevel: node.headingLevel } : {}),
                status: node.status,
              })),
            })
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
            const result = await this.articleDocumentService.getSectionView(articlePath, nodeId)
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
              .describe(
                "Complete proposed Markdown for this section (including its heading line, or `<!-- section: Title -->` for untitled `headingLevel: 0` sections, followed by body prose)."
              ),
            rationale: z
              .string()
              .min(1)
              .describe("Short explanation of why this edit improves or fulfills the section."),
          },
        },
        async args => {
          try {
            this.assertWorkspaceFence(expectedWorkspaceRoot)
            const result = await this.articleDocumentService.proposeSectionEdit(args)
            return formatToolJson(result)
          } catch (error) {
            return formatToolError(getErrorMessage(error))
          }
        }
      )
    }

    server.registerTool(
      "propose_selection_edit",
      {
        title: "Propose Selection Edit",
        description:
          "Creates a pending EditProposal replacing an exact passage in the article Markdown file without overwriting disk. Validates that originalText exists in the file and requires occurrenceIndex or surroundingContext when repeated.",
        inputSchema: {
          articlePath: z.string().min(1).describe("Workspace-relative POSIX path to the article Markdown file."),
          originalText: z.string().min(1).describe("Exact verbatim passage currently present in the article file."),
          replacementText: z.string().describe("Proposed replacement text for the passage."),
          rationale: z.string().min(1).describe("Short explanation of why this replacement improves the passage."),
          occurrenceIndex: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Optional 0-based occurrence index when originalText appears multiple times."),
          surroundingContext: z
            .string()
            .min(1)
            .optional()
            .describe("Optional surrounding snippet to disambiguate repeated occurrences of originalText."),
        },
      },
      async args => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          const result = await this.articleDocumentService.proposeSelectionEdit(args)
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

    server.registerTool(
      "search_help",
      {
        title: "Search Help Docs",
        description:
          "Search Loreloom's help docs. Use it whenever the writer asks how to use Loreloom itself (a feature, command, setting, shortcut, or workflow). Returns the best-matching articles; pass an empty query to list every article, then call read_help for the full text.",
        inputSchema: {
          query: z.string().describe("Search query, or an empty string to list every help article."),
        },
      },
      async ({ query }) => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          return formatToolJson(this.handleSearchHelp(query))
        } catch (error) {
          return formatToolError(getErrorMessage(error))
        }
      }
    )

    server.registerTool(
      "read_help",
      {
        title: "Read Help Article",
        description:
          "Returns one full help article as Markdown, using an articleId from search_help. Base how-to answers directly on the returned article.",
        inputSchema: {
          articleId: z
            .string()
            .min(1)
            .describe('Help article id in "section/article" form, e.g. "getting-started/welcome".'),
        },
      },
      async ({ articleId }) => {
        try {
          this.assertWorkspaceFence(expectedWorkspaceRoot)
          return formatToolJson(this.handleReadHelp(articleId))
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

  private handleSearchHelp(query: string) {
    // A real query wants a few focused hits; the empty-query listing hands the model the whole map.
    const trimmed = query.trim()
    const results = searchHelp(trimmed, trimmed ? 5 : Infinity)
    return {
      results: results.map(article => ({
        id: article.id,
        title: article.title,
        section: article.sectionTitle,
        summary: article.summary,
      })),
      hint: "Call read_help({ articleId }) for the full article before answering.",
    }
  }

  private handleReadHelp(articleId: string) {
    const article = findHelpArticle(articleId)
    if (!article) {
      throw new Error(`No help article with id "${articleId}".`)
    }
    return {
      id: article.id,
      title: article.title,
      section: article.sectionTitle,
      summary: article.summary,
      content: article.markdown,
    }
  }
}
