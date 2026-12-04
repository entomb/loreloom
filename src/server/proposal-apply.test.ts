import fs from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, describe, expect, it } from "vitest"
import type {
  AcceptProposalResponse,
  ApiErrorResponse,
  ProposalListResponse,
  RejectProposalResponse,
  SseEventMap,
  SseEventName,
} from "../shared/api-contracts.js"
import type { BlueprintNode } from "../shared/domain-types.js"
import { ArticleDocumentService } from "./article-document-service.js"
import { ArticleStore } from "./article-store.js"
import { HistoryService } from "./history-service.js"
import { createApp } from "./index.js"
import { LoreloomMcpServer } from "./loreloom-mcp-server.js"
import { ProposalStore } from "./proposal-store.js"
import { SseHub } from "./sse-hub.js"
import { WorkspaceError, WorkspaceService } from "./workspace-service.js"

type RecordedEvent = {
  [K in SseEventName]: {
    event: K
    data: SseEventMap[K]
  }
}[SseEventName]

interface ProposalTestFixture {
  tempRoot: string
  workspaceDir: string
  sseHub: SseHub
  events: RecordedEvent[]
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  historyService: HistoryService
  proposalStore: ProposalStore
  articleDocumentService: ArticleDocumentService
  mcpServer: LoreloomMcpServer
  baseUrl: string
  cleanup: () => Promise<void>
}

const INITIAL_ARTICLE_PATH = "posts/local-first-writing.md"
const INITIAL_ARTICLE_CONTENT = [
  "# Local-First AI Writing",
  "",
  "Plain Markdown stays readable everywhere.",
  "",
  "## Why Plain Files Matter",
  "",
  "Writers own their work when drafts remain standard Markdown.",
  "",
  "## Closing Thoughts",
  "",
  "Keep your workflow portable and inspectable.",
  "",
].join("\n")

const openFixtures: ProposalTestFixture[] = []

async function createFixture(): Promise<ProposalTestFixture> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-proposal-apply-"))
  const workspaceDir = path.join(tempRoot, "workspace")
  const recentsPath = path.join(tempRoot, "recents.json")
  await fs.mkdir(path.join(workspaceDir, "posts"), { recursive: true })
  await fs.writeFile(path.join(workspaceDir, INITIAL_ARTICLE_PATH), INITIAL_ARTICLE_CONTENT, "utf8")

  const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
  const events: RecordedEvent[] = []
  const originalBroadcast = sseHub.broadcast.bind(sseHub)
  sseHub.broadcast = (<K extends SseEventName>(event: K, data: SseEventMap[K]) => {
    events.push({ event, data } as RecordedEvent)
    originalBroadcast(event, data)
  }) as SseHub["broadcast"]

  const workspaceService = new WorkspaceService({
    sseHub,
    recentsPath,
    watchDebounceMs: 40,
    watchAwaitWriteFinishMs: 20,
  })
  await workspaceService.openWorkspace(workspaceDir)

  const articleStore = new ArticleStore({ workspaceService, sseHub })
  const historyService = new HistoryService({ workspaceService, sseHub })
  const proposalStore = new ProposalStore({ workspaceService, sseHub })
  const articleDocumentService = new ArticleDocumentService({
    workspaceService,
    articleStore,
    proposalStore,
    historyService,
    sseHub,
  })
  const mcpServer = new LoreloomMcpServer({
    workspaceService,
    articleDocumentService,
    sseHub,
    authToken: "proposal-test-mcp-token",
  })

  const { app } = createApp({
    mode: "production",
    sseHub,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    articleDocumentService,
    mcpServer,
  })

  const server = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo

  const fixture: ProposalTestFixture = {
    tempRoot,
    workspaceDir,
    sseHub,
    events,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    articleDocumentService,
    mcpServer,
    baseUrl: `http://127.0.0.1:${port}`,
    cleanup: async () => {
      await mcpServer.close()
      proposalStore.dispose()
      historyService.dispose()
      articleStore.dispose()
      await workspaceService.close()
      sseHub.closeAll()
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
      await fs.rm(tempRoot, { recursive: true, force: true })
    },
  }
  openFixtures.push(fixture)
  return fixture
}

function parseMcpToolJson<T>(result: unknown): T {
  const candidate = result as { content?: unknown } | null
  const items = Array.isArray(candidate?.content) ? candidate.content : []
  const firstText = items.find(
    (entry): entry is { type: "text"; text: string } =>
      typeof entry === "object" && entry !== null && "type" in entry && entry.type === "text"
  )
  if (!firstText) {
    throw new Error("Expected text content in MCP tool result")
  }
  return JSON.parse(firstText.text) as T
}

describe("ProposalStore accept/reject & isolated Git history integration", () => {
  afterEach(async () => {
    while (openFixtures.length > 0) {
      const fixture = openFixtures.pop()
      if (fixture) {
        await fixture.cleanup()
      }
    }
  })

  it("accepts a section proposal on an existing section, preserves siblings, reconciles to synced, and commits to .loreloom/history.git", async () => {
    const fixture = await createFixture()
    const seeded = await fixture.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const firstNode = seeded.sidecar.nodes.find(node => node.title === "Why Plain Files Matter")
    expect(firstNode).toBeDefined()

    // Simulate editing the prompt so the node becomes stale before accepting AI prose.
    const updatedBlueprint = await fixture.articleStore.updateBlueprint(
      INITIAL_ARTICLE_PATH,
      seeded.sidecar.nodes.map(node =>
        node.id === firstNode!.id ? { ...node, prompt: "Add a concrete portability benefit." } : node
      )
    )
    expect(updatedBlueprint.sidecar.nodes.find(node => node.id === firstNode!.id)?.status).toBe("stale")

    const proposal = await fixture.proposalStore.createProposal({
      articleId: updatedBlueprint.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: firstNode!.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText:
        "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown—editable in Obsidian, VS Code, or Git with zero migration friction.",
      rationale: "Highlight concrete portability benefits across tools",
    })

    fixture.events.length = 0
    const result = await fixture.articleDocumentService.acceptProposal(proposal.id)

    expect(result.proposal.status).toBe("accepted")
    expect(result.file.content).toBe(
      [
        "# Local-First AI Writing",
        "",
        "Plain Markdown stays readable everywhere.",
        "",
        "## Why Plain Files Matter",
        "",
        "Writers own their work when drafts remain standard Markdown—editable in Obsidian, VS Code, or Git with zero migration friction.",
        "",
        "## Closing Thoughts",
        "",
        "Keep your workflow portable and inspectable.",
        "",
      ].join("\n")
    )

    // Affected node transitions cleanly to synced with updated content hash.
    const reconciledFirst = result.article.sidecar.nodes.find(node => node.id === firstNode!.id)
    expect(reconciledFirst?.status).toBe("synced")
    expect(reconciledFirst?.anchor?.contentHash).not.toBe(firstNode!.anchor?.contentHash)

    // History commits include both the pre-overwrite safety snapshot and the AI edit commit (no `.git` in workspace root).
    expect(result.historyEntry).not.toBeNull()
    expect(result.historyEntry?.message).toContain("AI edit: Why Plain Files Matter")
    expect(result.historyEntry?.message).toContain("Highlight concrete portability benefits")

    const history = await fixture.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(history.entries).toHaveLength(2)
    expect(history.entries[0]?.sha).toBe(result.historyEntry?.sha)
    expect(history.entries[1]?.message).toContain("Snapshot before AI edit")
    await expect(fs.access(path.join(fixture.workspaceDir, ".git"))).rejects.toThrow(/ENOENT/i)

    // SSE broadcasts include proposal:updated, article:updated, and history:updated.
    const eventNames = fixture.events.map(entry => entry.event)
    expect(eventNames).toContain("proposal:updated")
    expect(eventNames).toContain("article:updated")
    expect(eventNames).toContain("history:updated")

    // Re-accepting an already-accepted proposal fails cleanly with 409 Conflict.
    await expect(fixture.articleDocumentService.acceptProposal(proposal.id)).rejects.toMatchObject({
      statusCode: 409,
    })
  })

  it("inserts an empty or unlinked nested blueprint node at the right position and heading level on accept", async () => {
    const fixture = await createFixture()
    const initial = await fixture.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const [firstNode, closingNode] = initial.sidecar.nodes
    expect(firstNode).toBeDefined()
    expect(closingNode).toBeDefined()

    const plannedChildId = "sec_child_empty"
    const plannedDeepId = "sec_deep_unlinked"
    const nodesWithPlanned: BlueprintNode[] = [
      { ...firstNode!, parentId: null, order: 0 },
      {
        id: plannedChildId,
        parentId: firstNode!.id,
        order: 0,
        title: "Zero Vendor Lock-in",
        prompt: "Explain why avoiding proprietary databases future-proofs drafts.",
        status: "empty",
        anchor: null,
      },
      {
        id: plannedDeepId,
        parentId: plannedChildId,
        order: 0,
        title: "Git Diff Friendliness",
        prompt: "Note clean line diffs in version control.",
        status: "unlinked",
        anchor: null,
      },
      { ...closingNode!, parentId: null, order: 1 },
    ]

    const savedBlueprint = await fixture.articleStore.updateBlueprint(INITIAL_ARTICLE_PATH, nodesWithPlanned)
    expect(savedBlueprint.sidecar.nodes.find(node => node.id === plannedChildId)?.status).toBe("empty")
    expect(savedBlueprint.sidecar.nodes.find(node => node.id === plannedDeepId)?.status).toBe("unlinked")

    // Even if the agent writes `##` instead of `###`, accepting normalizes the heading level to `###` for depth 1.
    const childProposal = await fixture.proposalStore.createProposal({
      articleId: savedBlueprint.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: plannedChildId,
      originalText: "",
      proposedText: "## Zero Vendor Lock-in\n\nNo proprietary database traps your archive.",
      rationale: "Draft nested subsection under Why Plain Files Matter",
    })

    const childResult = await fixture.articleDocumentService.acceptProposal(childProposal.id)
    expect(childResult.file.content).toContain("### Zero Vendor Lock-in\n\nNo proprietary database traps your archive.")
    expect(childResult.file.content.indexOf("### Zero Vendor Lock-in")).toBeGreaterThan(
      childResult.file.content.indexOf("## Why Plain Files Matter")
    )
    expect(childResult.file.content.indexOf("### Zero Vendor Lock-in")).toBeLessThan(
      childResult.file.content.indexOf("## Closing Thoughts")
    )
    expect(childResult.article.sidecar.nodes.find(node => node.id === plannedChildId)?.status).toBe("synced")
    expect(childResult.article.sidecar.nodes).toHaveLength(4)

    // Accept the depth-2 `unlinked` grandchild with body-only text (no heading line) -> inserts `####`.
    const deepProposal = await fixture.proposalStore.createProposal({
      articleId: savedBlueprint.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: plannedDeepId,
      originalText: "",
      proposedText: "Line-oriented Markdown diffs keep every revision reviewable.",
      rationale: "Restore unlinked grandchild section",
    })

    const deepResult = await fixture.articleDocumentService.acceptProposal(deepProposal.id)
    expect(deepResult.file.content).toContain(
      "#### Git Diff Friendliness\n\nLine-oriented Markdown diffs keep every revision reviewable."
    )
    expect(deepResult.file.content.indexOf("#### Git Diff Friendliness")).toBeGreaterThan(
      deepResult.file.content.indexOf("### Zero Vendor Lock-in")
    )
    expect(deepResult.file.content.indexOf("#### Git Diff Friendliness")).toBeLessThan(
      deepResult.file.content.indexOf("## Closing Thoughts")
    )
    expect(deepResult.article.sidecar.nodes.find(node => node.id === plannedDeepId)?.status).toBe("synced")
    expect(deepResult.article.sidecar.nodes).toHaveLength(4)

    // Pre-overwrite snapshot before first edit + 2 AI edit commits (second accept sees clean disk -> no extra snapshot).
    const history = await fixture.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(history.entries).toHaveLength(3)
  })

  it("applies exact selection replacement and rejects stale selections with 409 Conflict", async () => {
    const fixture = await createFixture()
    const article = await fixture.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)

    const validProposal = await fixture.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Keep your workflow portable and inspectable.",
      proposedText: "Keep your workflow portable, inspectable, and $0 to migrate.",
      rationale: "Sharpen closing line with zero-cost emphasis",
    })

    const accepted = await fixture.articleDocumentService.acceptProposal(validProposal.id)
    expect(accepted.proposal.status).toBe("accepted")
    expect(accepted.file.content).toContain("Keep your workflow portable, inspectable, and $0 to migrate.")
    expect(accepted.historyEntry?.message).toContain("AI edit: selection")

    // Create a selection proposal, then mutate the disk file so originalText disappears -> 409 Conflict.
    const staleProposal = await fixture.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Plain Markdown stays readable everywhere.",
      proposedText: "Plain Markdown works everywhere without lock-in.",
      rationale: "Tighten intro sentence",
    })

    const latestFile = await fixture.workspaceService.readFile(INITIAL_ARTICLE_PATH)
    await fixture.workspaceService.writeFile(
      INITIAL_ARTICLE_PATH,
      latestFile.content.replace("Plain Markdown stays readable everywhere.", "Markdown files never expire.")
    )

    await expect(fixture.articleDocumentService.acceptProposal(staleProposal.id)).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 409
    )

    // Proposal remains pending so the writer can revise or reject it, and disk stays at the manual edit.
    expect(fixture.proposalStore.getProposal(staleProposal.id)?.status).toBe("pending")
    const afterConflict = await fixture.workspaceService.readFile(INITIAL_ARTICLE_PATH)
    expect(afterConflict.content).toContain("Markdown files never expire.")
  })

  it("rejects a proposal without modifying the Markdown file or .loreloom/history.git", async () => {
    const fixture = await createFixture()
    const article = await fixture.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const targetNode = article.sidecar.nodes[0]!

    const proposal = await fixture.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: targetNode.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText: "## Why Plain Files Matter\n\nCompletely replaced text.",
      rationale: "Alternate angle",
    })

    fixture.events.length = 0
    const rejected = await fixture.proposalStore.rejectProposal(proposal.id)
    expect(rejected.proposal.status).toBe("rejected")

    const diskContent = await fs.readFile(path.join(fixture.workspaceDir, INITIAL_ARTICLE_PATH), "utf8")
    expect(diskContent).toBe(INITIAL_ARTICLE_CONTENT)

    const history = await fixture.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(history.entries).toHaveLength(0)

    expect(fixture.events.map(entry => entry.event)).toContain("proposal:updated")
    expect(fixture.events.map(entry => entry.event)).not.toContain("history:updated")

    // Cannot accept or re-reject a rejected proposal.
    await expect(fixture.articleDocumentService.acceptProposal(proposal.id)).rejects.toMatchObject({ statusCode: 409 })
    await expect(fixture.proposalStore.rejectProposal(proposal.id)).rejects.toMatchObject({ statusCode: 409 })
  })

  it("exposes GET /api/proposals, POST /api/proposals/:id/accept, and POST /api/proposals/:id/reject routes", async () => {
    const fixture = await createFixture()
    const article = await fixture.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const node = article.sidecar.nodes[0]!

    const propA = await fixture.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: node.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText: "## Why Plain Files Matter\n\nHTTP-accepted section prose.",
      rationale: "Refine via HTTP accept",
    })
    const propB = await fixture.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Keep your workflow portable and inspectable.",
      proposedText: "Discard this rewrite.",
      rationale: "Test HTTP reject",
    })

    const clientHeaders = { "X-Loreloom-Client": "1" }

    // Missing path -> 400; path traversal -> 400.
    const missingPathRes = await fetch(`${fixture.baseUrl}/api/proposals`, { headers: clientHeaders })
    expect(missingPathRes.status).toBe(400)
    const escapeRes = await fetch(`${fixture.baseUrl}/api/proposals?path=${encodeURIComponent("../secret.md")}`, {
      headers: clientHeaders,
    })
    expect(escapeRes.status).toBe(400)

    // List pending proposals for the article.
    const listRes = await fetch(
      `${fixture.baseUrl}/api/proposals?path=${encodeURIComponent(INITIAL_ARTICLE_PATH)}&status=pending`,
      { headers: clientHeaders }
    )
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as ProposalListResponse
    expect(listBody.path).toBe(INITIAL_ARTICLE_PATH)
    expect(listBody.proposals.map(p => p.id)).toEqual([propA.id, propB.id])

    // Accept propA via HTTP.
    const acceptRes = await fetch(`${fixture.baseUrl}/api/proposals/${propA.id}/accept`, {
      method: "POST",
      headers: clientHeaders,
    })
    expect(acceptRes.status).toBe(200)
    const acceptBody = (await acceptRes.json()) as AcceptProposalResponse
    expect(acceptBody.proposal.status).toBe("accepted")
    expect(acceptBody.file.content).toContain("HTTP-accepted section prose.")
    expect(acceptBody.article.sidecar.nodes.find(item => item.id === node.id)?.status).toBe("synced")
    expect(acceptBody.historyEntry?.message).toContain("Refine via HTTP accept")

    // Reject propB via HTTP.
    const rejectRes = await fetch(`${fixture.baseUrl}/api/proposals/${propB.id}/reject`, {
      method: "POST",
      headers: clientHeaders,
    })
    expect(rejectRes.status).toBe(200)
    const rejectBody = (await rejectRes.json()) as RejectProposalResponse
    expect(rejectBody.proposal.status).toBe("rejected")

    // Unknown proposal ID -> 404.
    const unknownRes = await fetch(`${fixture.baseUrl}/api/proposals/prop_nonexistent/accept`, {
      method: "POST",
      headers: clientHeaders,
    })
    expect(unknownRes.status).toBe(404)
    const unknownBody = (await unknownRes.json()) as ApiErrorResponse
    expect(unknownBody.error).toMatch(/not found/i)

    // Pending filter is now empty.
    const remainingRes = await fetch(
      `${fixture.baseUrl}/api/proposals?path=${encodeURIComponent(INITIAL_ARTICLE_PATH)}&status=pending`,
      { headers: clientHeaders }
    )
    const remainingBody = (await remainingRes.json()) as ProposalListResponse
    expect(remainingBody.proposals).toHaveLength(0)
  })

  it("completes the end-to-end MCP propose_section_edit -> restart-safe acceptProposal -> ArticleStore reconcile -> HistoryService pipeline", async () => {
    const fixture = await createFixture()

    // Seed an empty planned section in Blueprint.
    const seeded = await fixture.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const plannedNodeId = "sec_e2e_benchmarks"
    await fixture.articleStore.updateBlueprint(INITIAL_ARTICLE_PATH, [
      ...seeded.sidecar.nodes,
      {
        id: plannedNodeId,
        parentId: null,
        order: seeded.sidecar.nodes.length,
        title: "Real-World Speed",
        prompt: "Explain why local files open instantly.",
        status: "empty",
        anchor: null,
      },
    ])

    // Invoke `propose_section_edit` through LoreloomMcpServer over MCP InMemoryTransport.
    const mcp = fixture.mcpServer.createMcpServer()
    const client = new Client({ name: "loreloom-e2e-test", version: "0.1.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])

    try {
      const toolResult = await client.callTool({
        name: "propose_section_edit",
        arguments: {
          articlePath: INITIAL_ARTICLE_PATH,
          nodeId: plannedNodeId,
          markdown:
            "## Real-World Speed\n\nLocal Markdown files load in single-digit milliseconds with zero cloud roundtrips.",
          rationale: "Expand planned Real-World Speed section from blueprint prompt",
        },
      })

      expect(toolResult.isError).toBeUndefined()
      const created = parseMcpToolJson<{ proposalId: string; status: string }>(toolResult)
      expect(created.status).toBe("pending")

      // Disk file must NOT be modified yet (diff-review invariant).
      const beforeAcceptDisk = await fs.readFile(path.join(fixture.workspaceDir, INITIAL_ARTICLE_PATH), "utf8")
      expect(beforeAcceptDisk).not.toContain("Real-World Speed")

      // Prove crash-safe hydration: accept using a brand-new ProposalStore instance that has empty in-memory maps.
      const freshProposalStore = new ProposalStore({
        workspaceService: fixture.workspaceService,
        sseHub: fixture.sseHub,
      })
      const freshDocumentService = new ArticleDocumentService({
        workspaceService: fixture.workspaceService,
        articleStore: fixture.articleStore,
        proposalStore: freshProposalStore,
        historyService: fixture.historyService,
        sseHub: fixture.sseHub,
      })

      try {
        const accepted = await freshDocumentService.acceptProposal(created.proposalId)
        expect(accepted.proposal.status).toBe("accepted")
        expect(accepted.file.content).toContain(
          "## Real-World Speed\n\nLocal Markdown files load in single-digit milliseconds with zero cloud roundtrips."
        )

        const reconciledNode = accepted.article.sidecar.nodes.find(node => node.id === plannedNodeId)
        expect(reconciledNode?.status).toBe("synced")
        expect(reconciledNode?.anchor?.headingText).toBe("Real-World Speed")

        const history = await fixture.historyService.listHistory(INITIAL_ARTICLE_PATH)
        expect(history.entries).toHaveLength(2)
        expect(history.entries[0]?.message).toContain("AI edit: Real-World Speed")
        expect(history.entries[1]?.message).toContain("Snapshot before AI edit")
      } finally {
        freshProposalStore.dispose()
      }
    } finally {
      await Promise.all([client.close(), mcp.close()])
    }
  })
})
