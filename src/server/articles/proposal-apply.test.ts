import fs from "node:fs/promises"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type {
  AcceptAllProposalsResponse,
  AcceptProposalResponse,
  ApiErrorResponse,
  ProposalListResponse,
  RejectProposalResponse,
} from "../../shared/api-contracts.js"
import type { BlueprintNode } from "../../shared/domain-types.js"
import { ArticleDocumentService } from "./article-document-service.js"
import { AppError } from "../lib/app-error.js"
import { ProposalStore } from "./proposal-store.js"
import { connectInMemoryMcpClient } from "../test-utils/mcp-harness.js"
import { createCleanupStack, createTempWorkspaceHarness, startTestHttpServer } from "../test-utils/server-harness.js"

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

describe("ProposalStore persistence, accept/reject, & isolated Git history integration", () => {
  const cleanups = createCleanupStack()

  async function createProposalHarness() {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-proposal-apply-",
      files: { [INITIAL_ARTICLE_PATH]: INITIAL_ARTICLE_CONTENT },
      watchDebounceMs: 40,
      watchAwaitWriteFinishMs: 20,
      mcpAuthToken: "proposal-test-mcp-token",
    })
    cleanups.add(harness.cleanup)
    return harness
  }

  afterEach(async () => {
    await cleanups.run()
  })

  it("creates, persists, hydrates, and updates proposals while broadcasting SSE events", async () => {
    const harness = await createProposalHarness()
    const sidecar = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)

    const created = await harness.proposalStore.createProposal({
      articleId: sidecar.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: sidecar.sidecar.nodes[0]?.id ?? null,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText: "## Why Plain Files Matter\n\nPlain Markdown keeps writers in permanent control.",
      rationale: "Sharpen the opening claim.",
    })

    expect(created.id).toMatch(/^prop_/)
    expect(created.status).toBe("pending")
    expect(harness.proposalStore.getProposal(created.id)?.rationale).toBe("Sharpen the opening claim.")
    expect(await harness.proposalStore.listProposals(sidecar.sidecar.articleId)).toHaveLength(1)
    expect(await harness.proposalStore.listProposals(INITIAL_ARTICLE_PATH)).toHaveLength(1)

    const persistedRaw = await fs.readFile(
      path.join(harness.workspaceDir, ".loreloom", "proposals", `${sidecar.sidecar.articleId}.json`),
      "utf8"
    )
    expect(persistedRaw).toContain(created.id)

    const updated = await harness.proposalStore.updateStatus(created.id, "accepted")
    expect(updated.status).toBe("accepted")

    // Verify a fresh ProposalStore hydrates persisted proposals from disk.
    const reloadedStore = new ProposalStore({ workspaceService: harness.workspaceService })
    cleanups.add(() => reloadedStore.dispose())
    const hydrated = await reloadedStore.listProposals(sidecar.sidecar.articleId)
    expect(hydrated).toHaveLength(1)
    expect(hydrated[0]?.status).toBe("accepted")

    const eventNames = harness.events.map(item => item.event)
    expect(eventNames).toContain("proposal:created")
    expect(eventNames).toContain("proposal:updated")
  })

  it("accepts a section proposal on an existing section, preserves siblings, reconciles to synced, and commits to .loreloom/history.git", async () => {
    const harness = await createProposalHarness()
    const seeded = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const firstNode = seeded.sidecar.nodes.find(node => node.title === "Why Plain Files Matter")
    expect(firstNode).toBeDefined()

    // Simulate editing the prompt so the node becomes stale before accepting AI prose.
    const updatedBlueprint = await harness.articleStore.updateBlueprint(
      INITIAL_ARTICLE_PATH,
      seeded.sidecar.nodes.map(node =>
        node.id === firstNode!.id ? { ...node, prompt: "Add a concrete portability benefit." } : node
      )
    )
    expect(updatedBlueprint.sidecar.nodes.find(node => node.id === firstNode!.id)?.status).toBe("stale")

    const proposal = await harness.proposalStore.createProposal({
      articleId: updatedBlueprint.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: firstNode!.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText:
        "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown—editable in Obsidian, VS Code, or Git with zero migration friction.",
      rationale: "Highlight concrete portability benefits across tools",
    })

    harness.clearEvents()
    const result = await harness.articleDocumentService.acceptProposal(proposal.id)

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

    const reconciledFirst = result.article.sidecar.nodes.find(node => node.id === firstNode!.id)
    expect(reconciledFirst?.status).toBe("synced")
    expect(reconciledFirst?.anchor?.contentHash).not.toBe(firstNode!.anchor?.contentHash)

    expect(result.historyEntry).not.toBeNull()
    expect(result.historyEntry?.message).toContain("AI edit: Why Plain Files Matter")
    expect(result.historyEntry?.message).toContain("Highlight concrete portability benefits")

    const history = await harness.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(history.entries).toHaveLength(2)
    expect(history.entries[0]?.sha).toBe(result.historyEntry?.sha)
    expect(history.entries[1]?.message).toContain("Snapshot before AI edit")
    await expect(fs.access(path.join(harness.workspaceDir, ".git"))).rejects.toThrow(/ENOENT/i)

    const eventNames = harness.events.map(entry => entry.event)
    expect(eventNames).toContain("proposal:updated")
    expect(eventNames).toContain("article:updated")
    expect(eventNames).toContain("history:updated")

    await expect(harness.articleDocumentService.acceptProposal(proposal.id)).rejects.toMatchObject({
      statusCode: 409,
    })
  })

  it("inserts an empty or unlinked nested blueprint node at the right position and heading level on accept", async () => {
    const harness = await createProposalHarness()
    const initial = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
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

    const savedBlueprint = await harness.articleStore.updateBlueprint(INITIAL_ARTICLE_PATH, nodesWithPlanned)
    expect(savedBlueprint.sidecar.nodes.find(node => node.id === plannedChildId)?.status).toBe("empty")
    expect(savedBlueprint.sidecar.nodes.find(node => node.id === plannedDeepId)?.status).toBe("unlinked")

    const childProposal = await harness.proposalStore.createProposal({
      articleId: savedBlueprint.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: plannedChildId,
      originalText: "",
      proposedText: "## Zero Vendor Lock-in\n\nNo proprietary database traps your archive.",
      rationale: "Draft nested subsection under Why Plain Files Matter",
    })

    const childResult = await harness.articleDocumentService.acceptProposal(childProposal.id)
    expect(childResult.file.content).toContain("### Zero Vendor Lock-in\n\nNo proprietary database traps your archive.")
    expect(childResult.file.content.indexOf("### Zero Vendor Lock-in")).toBeGreaterThan(
      childResult.file.content.indexOf("## Why Plain Files Matter")
    )
    expect(childResult.file.content.indexOf("### Zero Vendor Lock-in")).toBeLessThan(
      childResult.file.content.indexOf("## Closing Thoughts")
    )
    expect(childResult.article.sidecar.nodes.find(node => node.id === plannedChildId)?.status).toBe("synced")
    expect(childResult.article.sidecar.nodes).toHaveLength(4)

    const deepProposal = await harness.proposalStore.createProposal({
      articleId: savedBlueprint.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: plannedDeepId,
      originalText: "",
      proposedText: "Line-oriented Markdown diffs keep every revision reviewable.",
      rationale: "Restore unlinked grandchild section",
    })

    const deepResult = await harness.articleDocumentService.acceptProposal(deepProposal.id)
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
    const historyAfterDeep = await harness.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(historyAfterDeep.entries).toHaveLength(3)
  })

  it("applies exact selection replacement and rejects stale selections with 409 Conflict", async () => {
    const harness = await createProposalHarness()
    const article = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)

    const validProposal = await harness.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Keep your workflow portable and inspectable.",
      proposedText: "Keep your workflow portable, inspectable, and $0 to migrate.",
      rationale: "Sharpen closing line with zero-cost emphasis",
    })

    const accepted = await harness.articleDocumentService.acceptProposal(validProposal.id)
    expect(accepted.proposal.status).toBe("accepted")
    expect(accepted.file.content).toContain("Keep your workflow portable, inspectable, and $0 to migrate.")
    expect(accepted.historyEntry?.message).toContain("AI edit: selection")

    const staleProposal = await harness.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Plain Markdown stays readable everywhere.",
      proposedText: "Plain Markdown works everywhere without lock-in.",
      rationale: "Tighten intro sentence",
    })

    const latestFile = await harness.workspaceService.readFile(INITIAL_ARTICLE_PATH)
    await harness.workspaceService.writeFile(
      INITIAL_ARTICLE_PATH,
      latestFile.content.replace("Plain Markdown stays readable everywhere.", "Markdown files never expire.")
    )

    await expect(harness.articleDocumentService.acceptProposal(staleProposal.id)).rejects.toSatisfy(
      (err: unknown) => err instanceof AppError && err.statusCode === 409
    )

    expect(harness.proposalStore.getProposal(staleProposal.id)?.status).toBe("pending")
    const afterConflict = await harness.workspaceService.readFile(INITIAL_ARTICLE_PATH)
    expect(afterConflict.content).toContain("Markdown files never expire.")
  })

  it("rejects a proposal without modifying the Markdown file or .loreloom/history.git", async () => {
    const harness = await createProposalHarness()
    const article = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const targetNode = article.sidecar.nodes[0]!

    const proposal = await harness.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: targetNode.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText: "## Why Plain Files Matter\n\nCompletely replaced text.",
      rationale: "Alternate angle",
    })

    harness.clearEvents()
    const rejected = await harness.proposalStore.rejectProposal(proposal.id)
    expect(rejected.proposal.status).toBe("rejected")

    const diskContent = await fs.readFile(path.join(harness.workspaceDir, INITIAL_ARTICLE_PATH), "utf8")
    expect(diskContent).toBe(INITIAL_ARTICLE_CONTENT)
    const historyAfterReject = await harness.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(historyAfterReject.entries).toHaveLength(0)

    expect(harness.events.map(entry => entry.event)).toContain("proposal:updated")
    expect(harness.events.map(entry => entry.event)).not.toContain("history:updated")

    await expect(harness.articleDocumentService.acceptProposal(proposal.id)).rejects.toMatchObject({ statusCode: 409 })
    await expect(harness.proposalStore.rejectProposal(proposal.id)).rejects.toMatchObject({ statusCode: 409 })
  })

  it("exposes GET /api/proposals, POST /api/proposals/:id/accept, and POST /api/proposals/:id/reject routes", async () => {
    const harness = await createProposalHarness()
    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
      articleStore: harness.articleStore,
      historyService: harness.historyService,
      proposalStore: harness.proposalStore,
      settingsService: harness.settingsService,
      articleDocumentService: harness.articleDocumentService,
      mcpServer: harness.mcpServer,
    })
    cleanups.add(httpHandle.close)

    const article = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const node = article.sidecar.nodes[0]!

    const propA = await harness.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: node.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText: "## Why Plain Files Matter\n\nHTTP-accepted section prose.",
      rationale: "Refine via HTTP accept",
    })
    const propB = await harness.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Keep your workflow portable and inspectable.",
      proposedText: "Discard this rewrite.",
      rationale: "Test HTTP reject",
    })

    // Missing path -> 400; path traversal -> 400.
    const missingPathRes = await httpHandle.fetchApi("/api/proposals")
    expect(missingPathRes.status).toBe(400)
    const escapeRes = await httpHandle.fetchApi(`/api/proposals?path=${encodeURIComponent("../secret.md")}`)
    expect(escapeRes.status).toBe(400)

    const listRes = await httpHandle.fetchApi(
      `/api/proposals?path=${encodeURIComponent(INITIAL_ARTICLE_PATH)}&status=pending`
    )
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as ProposalListResponse
    expect(listBody.path).toBe(INITIAL_ARTICLE_PATH)
    expect(listBody.proposals.map(p => p.id)).toEqual([propA.id, propB.id])

    const acceptRes = await httpHandle.fetchApi(`/api/proposals/${propA.id}/accept`, { method: "POST" })
    expect(acceptRes.status).toBe(200)
    const acceptBody = (await acceptRes.json()) as AcceptProposalResponse
    expect(acceptBody.proposal.status).toBe("accepted")
    expect(acceptBody.file.content).toContain("HTTP-accepted section prose.")
    expect(acceptBody.article.sidecar.nodes.find(item => item.id === node.id)?.status).toBe("synced")
    expect(acceptBody.historyEntry?.message).toContain("Refine via HTTP accept")

    const rejectRes = await httpHandle.fetchApi(`/api/proposals/${propB.id}/reject`, { method: "POST" })
    expect(rejectRes.status).toBe(200)
    expect(((await rejectRes.json()) as RejectProposalResponse).proposal.status).toBe("rejected")

    const unknownRes = await httpHandle.fetchApi("/api/proposals/prop_nonexistent/accept", { method: "POST" })
    expect(unknownRes.status).toBe(404)
    expect(((await unknownRes.json()) as ApiErrorResponse).error).toMatch(/not found/i)

    const remainingRes = await httpHandle.fetchApi(
      `/api/proposals?path=${encodeURIComponent(INITIAL_ARTICLE_PATH)}&status=pending`
    )
    expect(((await remainingRes.json()) as ProposalListResponse).proposals).toHaveLength(0)
  })

  it("completes the end-to-end MCP propose_section_edit -> restart-safe acceptProposal -> ArticleStore reconcile -> HistoryService pipeline", async () => {
    const harness = await createProposalHarness()

    const seeded = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const plannedNodeId = "sec_e2e_benchmarks"
    await harness.articleStore.updateBlueprint(INITIAL_ARTICLE_PATH, [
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

    const mcpClient = await connectInMemoryMcpClient(harness.mcpServer, { clientName: "loreloom-e2e-test" })
    cleanups.add(mcpClient.close)

    const created = await mcpClient.callToolJson<{ proposalId: string; status: string }>("propose_section_edit", {
      articlePath: INITIAL_ARTICLE_PATH,
      nodeId: plannedNodeId,
      markdown:
        "## Real-World Speed\n\nLocal Markdown files load in single-digit milliseconds with zero cloud roundtrips.",
      rationale: "Expand planned Real-World Speed section from blueprint prompt",
    })
    expect(created.status).toBe("pending")

    const beforeAcceptDisk = await fs.readFile(path.join(harness.workspaceDir, INITIAL_ARTICLE_PATH), "utf8")
    expect(beforeAcceptDisk).not.toContain("Real-World Speed")

    // Prove crash-safe hydration: accept using a brand-new ProposalStore with empty in-memory maps.
    const freshProposalStore = new ProposalStore({
      workspaceService: harness.workspaceService,
      sseHub: harness.sseHub,
    })
    cleanups.add(() => freshProposalStore.dispose())
    const freshDocumentService = new ArticleDocumentService({
      workspaceService: harness.workspaceService,
      articleStore: harness.articleStore,
      proposalStore: freshProposalStore,
      historyService: harness.historyService,
      sseHub: harness.sseHub,
    })

    const accepted = await freshDocumentService.acceptProposal(created.proposalId)
    expect(accepted.proposal.status).toBe("accepted")
    expect(accepted.file.content).toContain(
      "## Real-World Speed\n\nLocal Markdown files load in single-digit milliseconds with zero cloud roundtrips."
    )
    expect(accepted.article.sidecar.nodes.find(node => node.id === plannedNodeId)).toMatchObject({
      status: "synced",
      anchor: { headingText: "Real-World Speed" },
    })

    const history = await harness.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(history.entries).toHaveLength(2)
    expect(history.entries[0]?.message).toContain("AI edit: Real-World Speed")
    expect(history.entries[1]?.message).toContain("Snapshot before AI edit")
  })

  it("accepts 3 non-overlapping proposals in one lock with a single pre-batch snapshot and batch commit", async () => {
    const harness = await createProposalHarness()
    const seeded = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const whyNode = seeded.sidecar.nodes.find(node => node.title === "Why Plain Files Matter")
    expect(whyNode).toBeDefined()

    const sectionProposal = await harness.proposalStore.createProposal({
      articleId: seeded.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: whyNode!.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText: "## Why Plain Files Matter\n\nWriters own their work when drafts stay portable across editors.",
      rationale: "Emphasize portability",
    })
    const selectionA = await harness.proposalStore.createProposal({
      articleId: seeded.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Plain Markdown stays readable everywhere.",
      proposedText: "Plain Markdown stays readable anywhere.",
      rationale: "Tighten intro",
    })
    const selectionB = await harness.proposalStore.createProposal({
      articleId: seeded.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Keep your workflow portable and inspectable.",
      proposedText: "Keep your workflow portable, reviewable, and inspectable.",
      rationale: "Sharpen closing",
    })

    harness.clearEvents()
    const result = await harness.articleDocumentService.acceptAllProposals({ path: INITIAL_ARTICLE_PATH })

    expect(result.path).toBe(INITIAL_ARTICLE_PATH)
    expect(result.accepted).toHaveLength(3)
    expect(result.failed).toHaveLength(0)
    expect(result.accepted.map(item => item.id)).toEqual(
      expect.arrayContaining([sectionProposal.id, selectionA.id, selectionB.id])
    )
    expect(result.file.content).toContain("Writers own their work when drafts stay portable across editors.")
    expect(result.file.content).toContain("Plain Markdown stays readable anywhere.")
    expect(result.file.content).toContain("Keep your workflow portable, reviewable, and inspectable.")
    expect(result.historyEntry).not.toBeNull()
    expect(result.historyEntry?.message).toContain("AI batch edit: accepted 3 proposals")

    const history = await harness.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(history.entries).toHaveLength(2)
    expect(history.entries[0]?.sha).toBe(result.historyEntry?.sha)
    expect(history.entries[1]?.message).toContain("Snapshot before accepting 3 AI edits")

    const remaining = await harness.proposalStore.listProposals(INITIAL_ARTICLE_PATH, { status: "pending" })
    expect(remaining).toHaveLength(0)
    for (const id of [sectionProposal.id, selectionA.id, selectionB.id]) {
      expect(harness.proposalStore.getProposal(id)?.status).toBe("accepted")
    }
    expect(result.article.sidecar.nodes.find(node => node.id === whyNode!.id)?.status).toBe("synced")

    const eventNames = harness.events.map(entry => entry.event)
    expect(eventNames).toContain("proposal:updated")
    expect(eventNames).toContain("article:updated")
    expect(eventNames).toContain("history:updated")
  })

  it("applies compatible proposals while reporting stale conflicts as failed without rolling back", async () => {
    const harness = await createProposalHarness()
    const seeded = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const whyNode = seeded.sidecar.nodes.find(node => node.title === "Why Plain Files Matter")
    expect(whyNode).toBeDefined()

    const sharedOriginal = "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown."
    const firstEdit = await harness.proposalStore.createProposal({
      articleId: seeded.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: whyNode!.id,
      originalText: sharedOriginal,
      proposedText: "## Why Plain Files Matter\n\nFirst rewrite wins for this section.",
      rationale: "First rewrite",
    })
    const conflictingEdit = await harness.proposalStore.createProposal({
      articleId: seeded.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: whyNode!.id,
      originalText: sharedOriginal,
      proposedText: "## Why Plain Files Matter\n\nSecond rewrite conflicts with the first.",
      rationale: "Conflicting rewrite",
    })
    const independentEdit = await harness.proposalStore.createProposal({
      articleId: seeded.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "selection",
      nodeId: null,
      originalText: "Keep your workflow portable and inspectable.",
      proposedText: "Keep your workflow portable and auditable.",
      rationale: "Independent closing tweak",
    })

    const result = await harness.articleDocumentService.acceptAllProposals({ path: INITIAL_ARTICLE_PATH })

    expect(result.accepted.map(item => item.id)).toEqual(expect.arrayContaining([firstEdit.id, independentEdit.id]))
    expect(result.accepted).toHaveLength(2)
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0]?.proposalId).toBe(conflictingEdit.id)
    expect(result.failed[0]?.code).toBe("PROPOSAL_STALE")
    expect(result.file.content).toContain("First rewrite wins for this section.")
    expect(result.file.content).not.toContain("Second rewrite conflicts with the first.")
    expect(result.file.content).toContain("Keep your workflow portable and auditable.")
    expect(harness.proposalStore.getProposal(conflictingEdit.id)?.status).toBe("pending")
    expect(harness.proposalStore.getProposal(firstEdit.id)?.status).toBe("accepted")
  })

  it("returns empty accepted/failed without touching disk or history when nothing is pending", async () => {
    const harness = await createProposalHarness()
    await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const beforeDisk = await fs.readFile(path.join(harness.workspaceDir, INITIAL_ARTICLE_PATH), "utf8")

    const result = await harness.articleDocumentService.acceptAllProposals({ path: INITIAL_ARTICLE_PATH })

    expect(result.accepted).toEqual([])
    expect(result.failed).toEqual([])
    expect(result.historyEntry).toBeNull()
    expect(result.file.content).toBe(beforeDisk)
    const afterDisk = await fs.readFile(path.join(harness.workspaceDir, INITIAL_ARTICLE_PATH), "utf8")
    expect(afterDisk).toBe(beforeDisk)
    const history = await harness.historyService.listHistory(INITIAL_ARTICLE_PATH)
    expect(history.entries).toHaveLength(0)
  })

  it("exposes POST /api/proposals/accept-all over HTTP with validation", async () => {
    const harness = await createProposalHarness()
    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
      articleStore: harness.articleStore,
      historyService: harness.historyService,
      proposalStore: harness.proposalStore,
      settingsService: harness.settingsService,
      articleDocumentService: harness.articleDocumentService,
      mcpServer: harness.mcpServer,
    })
    cleanups.add(httpHandle.close)

    const article = await harness.articleStore.ensureSidecar(INITIAL_ARTICLE_PATH)
    const node = article.sidecar.nodes[0]!
    const proposal = await harness.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: INITIAL_ARTICLE_PATH,
      kind: "section",
      nodeId: node.id,
      originalText: "## Why Plain Files Matter\n\nWriters own their work when drafts remain standard Markdown.",
      proposedText: "## Why Plain Files Matter\n\nHTTP batch-accepted section prose.",
      rationale: "Refine via HTTP batch accept",
    })

    const missingPathRes = await httpHandle.fetchApi("/api/proposals/accept-all", {
      method: "POST",
      body: JSON.stringify({}),
    })
    expect(missingPathRes.status).toBe(400)

    const acceptRes = await httpHandle.fetchApi("/api/proposals/accept-all", {
      method: "POST",
      body: JSON.stringify({ path: INITIAL_ARTICLE_PATH }),
    })
    expect(acceptRes.status).toBe(200)
    const acceptBody = (await acceptRes.json()) as AcceptAllProposalsResponse
    expect(acceptBody.accepted.map(item => item.id)).toContain(proposal.id)
    expect(acceptBody.failed).toEqual([])
    expect(acceptBody.file.content).toContain("HTTP batch-accepted section prose.")
    expect(acceptBody.historyEntry?.message).toContain("AI batch edit: accepted 1 proposals")
  })
})
