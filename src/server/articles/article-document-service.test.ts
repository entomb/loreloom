import { promises as fs } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  ApiErrorResponse,
  SseEventMap,
  SseEventName,
  SseWorkspaceChangedPayload,
} from "../../shared/api-contracts.js"
import { ArticleDocumentService } from "./article-document-service.js"
import { ArticleStore } from "./article-store.js"
import { HistoryService } from "../workspace/history-service.js"
import { createApp } from "../app.js"
import { ProposalStore } from "./proposal-store.js"
import { SectionReconciler } from "./section-reconciler.js"
import { SettingsService } from "../studio/settings-service.js"
import { SseHub } from "../http/sse-hub.js"
import { WorkspaceService } from "../workspace/workspace-service.js"

interface EngineFixture {
  tempRoot: string
  workspaceDir: string
  otherWorkspaceDir: string
  sseHub: SseHub
  workspaceEvents: SseWorkspaceChangedPayload[]
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  historyService: HistoryService
  proposalStore: ProposalStore
  settingsService: SettingsService
  sectionReconciler: SectionReconciler
  articleDocumentService: ArticleDocumentService
  baseUrl: string
  cleanup: () => Promise<void>
}

const openFixtures: EngineFixture[] = []

async function createEngineFixture(
  options: { watchDebounceMs?: number; watchAwaitWriteFinishMs?: number } = {}
): Promise<EngineFixture> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-engine-test-"))
  const workspaceDir = path.join(tempRoot, "workspace-a")
  const otherWorkspaceDir = path.join(tempRoot, "workspace-b")
  await fs.mkdir(workspaceDir, { recursive: true })
  await fs.mkdir(otherWorkspaceDir, { recursive: true })

  const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
  const workspaceEvents: SseWorkspaceChangedPayload[] = []
  const originalBroadcast = sseHub.broadcast.bind(sseHub)
  sseHub.broadcast = (<K extends SseEventName>(event: K, data: SseEventMap[K]) => {
    if (event === "workspace:changed") {
      workspaceEvents.push(data as SseWorkspaceChangedPayload)
    }
    originalBroadcast(event, data)
  }) as SseHub["broadcast"]

  const workspaceService = new WorkspaceService({
    sseHub,
    recentsPath: path.join(tempRoot, "recents.json"),
    watchDebounceMs: options.watchDebounceMs ?? 40,
    watchAwaitWriteFinishMs: options.watchAwaitWriteFinishMs ?? 20,
  })
  const sectionReconciler = new SectionReconciler()
  const articleStore = new ArticleStore({ workspaceService, sseHub, sectionReconciler })
  const historyService = new HistoryService({
    workspaceService,
    sseHub,
    historyOwnersPath: path.join(tempRoot, "history-owners.json"),
  })
  const proposalStore = new ProposalStore({ workspaceService, sseHub })
  const settingsService = new SettingsService({
    sseHub,
    globalSettingsPath: path.join(tempRoot, "settings.json"),
  })
  const articleDocumentService = new ArticleDocumentService({
    workspaceService,
    articleStore,
    proposalStore,
    historyService,
    settingsService,
    sectionReconciler,
    sseHub,
  })

  await workspaceService.openWorkspace(workspaceDir)
  await workspaceService.initializeWorkspace()

  const { app } = createApp({
    mode: "production",
    sseHub,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    settingsService,
    articleDocumentService,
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

  const fixture: EngineFixture = {
    tempRoot,
    workspaceDir,
    otherWorkspaceDir,
    sseHub,
    workspaceEvents,
    workspaceService,
    articleStore,
    historyService,
    proposalStore,
    settingsService,
    sectionReconciler,
    articleDocumentService,
    baseUrl: `http://127.0.0.1:${port}`,
    cleanup: async () => {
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

describe("ArticleDocumentService unified coordinator", () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    while (openFixtures.length > 0) {
      const fixture = openFixtures.pop()
      if (fixture) {
        await fixture.cleanup()
      }
    }
  })

  it("snapshots dirty un-checkpointed content before save, reorder, proposal accept, and history restore (C1#2, H8)", async () => {
    const fixture = await createEngineFixture()
    const initialContent = "# Essay\n\n## Alpha\n\nInitial alpha prose.\n\n## Beta\n\nInitial beta prose.\n"
    await fixture.workspaceService.createFile("posts/essay.md", initialContent)

    // 1. saveDraft snapshots un-checkpointed initial content before overwriting disk.
    const savedV2 = "# Essay\n\n## Alpha\n\nEdited alpha v2.\n\n## Beta\n\nInitial beta prose.\n"
    await fixture.articleDocumentService.saveDraft({
      path: "posts/essay.md",
      content: savedV2,
      saveSource: "autosave",
    })
    const afterSaveHistory = await fixture.historyService.listHistory("posts/essay.md")
    expect(afterSaveHistory.entries).toHaveLength(1)
    expect(afterSaveHistory.entries[0]?.message).toContain("Snapshot before save")
    const snapBeforeSave = await fixture.historyService.readRevisionSnapshot(
      "posts/essay.md",
      afterSaveHistory.entries[0]!.sha
    )
    expect(snapBeforeSave.content).toBe(initialContent)

    // 2. reorderDraft snapshots dirty v2 before reordering and committing the reorder.
    const sidecar = await fixture.articleDocumentService.getArticle("posts/essay.md")
    const [alphaNode, betaNode] = sidecar.sidecar.nodes
    await fixture.articleDocumentService.updateBlueprint({
      path: "posts/essay.md",
      nodes: [
        { ...betaNode!, order: 0 },
        { ...alphaNode!, order: 1 },
      ],
    })
    const reordered = await fixture.articleDocumentService.reorderDraft({ path: "posts/essay.md" })
    expect(reordered).toMatchObject({ changed: true })

    const afterReorderHistory = await fixture.historyService.listHistory("posts/essay.md")
    expect(afterReorderHistory.entries[0]?.message).toBe("Reorder sections in posts/essay.md")
    expect(afterReorderHistory.entries[1]?.message).toContain("Snapshot before reorder")
    const snapBeforeReorder = await fixture.historyService.readRevisionSnapshot(
      "posts/essay.md",
      afterReorderHistory.entries[1]!.sha
    )
    expect(snapBeforeReorder.content).toBe(savedV2)

    // 3. Un-checkpointed external edit before acceptProposal -> snapshots dirty content first.
    const dirtyBeforeProposal = reordered.file.content.replace(
      "Initial beta prose.",
      "Uncheckpointed manual beta note."
    )
    await fs.writeFile(path.join(fixture.workspaceDir, "posts/essay.md"), dirtyBeforeProposal, "utf8")
    const proposal = await fixture.articleDocumentService.proposeSectionEdit({
      articlePath: "posts/essay.md",
      nodeId: alphaNode!.id,
      markdown: "## Alpha\n\nAI polished alpha prose.",
      rationale: "Tighten Alpha",
    })
    await fixture.articleDocumentService.acceptProposal(proposal.proposalId)

    const afterProposalHistory = await fixture.historyService.listHistory("posts/essay.md")
    expect(afterProposalHistory.entries[0]?.message).toContain("AI edit: Alpha")
    expect(afterProposalHistory.entries[1]?.message).toContain("Snapshot before AI edit")
    const snapBeforeProposal = await fixture.historyService.readRevisionSnapshot(
      "posts/essay.md",
      afterProposalHistory.entries[1]!.sha
    )
    expect(snapBeforeProposal.content).toBe(dirtyBeforeProposal)

    // 4. Un-checkpointed edit before restoreRevision -> snapshots dirty edit before restoring initial v1.
    const currentBeforeRestore = await fixture.workspaceService.readFile("posts/essay.md")
    const dirtyBeforeRestore = `${currentBeforeRestore.content}\nUnsaved footer.\n`
    await fs.writeFile(path.join(fixture.workspaceDir, "posts/essay.md"), dirtyBeforeRestore, "utf8")
    const restored = await fixture.articleDocumentService.restoreRevision({
      path: "posts/essay.md",
      sha: afterSaveHistory.entries[0]!.sha,
    })
    expect(restored.file.content).toBe(initialContent)

    const afterRestoreHistory = await fixture.historyService.listHistory("posts/essay.md")
    expect(afterRestoreHistory.entries[0]?.message).toContain("Restore posts/essay.md to")
    expect(afterRestoreHistory.entries[1]?.message).toContain("Snapshot before restore")
    const snapBeforeRestore = await fixture.historyService.readRevisionSnapshot(
      "posts/essay.md",
      afterRestoreHistory.entries[1]!.sha
    )
    expect(snapBeforeRestore.content).toBe(dirtyBeforeRestore)
  })

  it("rejects stale section proposals with HTTP 409 PROPOSAL_STALE without touching disk (H1)", async () => {
    const fixture = await createEngineFixture()
    await fixture.workspaceService.createFile(
      "posts/fresh.md",
      "# Freshness\n\n## Intro\n\nOriginal intro paragraph.\n\n## End\n\nClosing.\n"
    )
    const article = await fixture.articleStore.ensureSidecar("posts/fresh.md")
    const introNode = article.sidecar.nodes[0]!

    const created = await fixture.articleDocumentService.proposeSectionEdit({
      articlePath: "posts/fresh.md",
      nodeId: introNode.id,
      markdown: "## Intro\n\nAI replacement intro.",
      rationale: "Rewrite intro",
    })

    // Writer manually edits the same section on disk before accepting the proposal.
    const manuallyEdited = "# Freshness\n\n## Intro\n\nHuman edited intro paragraph.\n\n## End\n\nClosing.\n"
    await fs.writeFile(path.join(fixture.workspaceDir, "posts/fresh.md"), manuallyEdited, "utf8")

    await expect(fixture.articleDocumentService.acceptProposal(created.proposalId)).rejects.toMatchObject({
      statusCode: 409,
      code: "PROPOSAL_STALE",
    })

    expect(await fs.readFile(path.join(fixture.workspaceDir, "posts/fresh.md"), "utf8")).toBe(manuallyEdited)
    expect(fixture.proposalStore.getProposal(created.proposalId)?.status).toBe("pending")
  })

  it("enforces selection ambiguity 409 and exact occurrence targeting on both LF and CRLF files (H5, NEW-9)", async () => {
    const fixture = await createEngineFixture()
    const lfContent = [
      "# Repeats",
      "",
      "## First",
      "",
      "Prefix A. Repeat this sentence. Suffix A.",
      "",
      "## Second",
      "",
      "Prefix B. Repeat this sentence. Suffix B.",
      "",
    ].join("\n")
    const crlfContent = lfContent.replaceAll("\n", "\r\n")

    await fixture.workspaceService.createFile("posts/lf.md", lfContent)
    await fixture.workspaceService.createFile("posts/crlf.md", crlfContent)

    // Ambiguous selection without occurrenceIndex or surroundingContext fails with 409 PROPOSAL_AMBIGUOUS on both LF and CRLF.
    for (const filePath of ["posts/lf.md", "posts/crlf.md"]) {
      await expect(
        fixture.articleDocumentService.proposeSelectionEdit({
          articlePath: filePath,
          originalText: "Repeat this sentence.",
          replacementText: "Updated second occurrence.",
          rationale: "Ambiguous call",
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "PROPOSAL_AMBIGUOUS",
      })
    }

    // Disambiguated with occurrenceIndex: 1 replaces ONLY the second occurrence on LF.
    const lfProp = await fixture.articleDocumentService.proposeSelectionEdit({
      articlePath: "posts/lf.md",
      originalText: "Repeat this sentence.",
      replacementText: "Updated second LF.",
      rationale: "Update second match",
      occurrenceIndex: 1,
    })
    const lfAccepted = await fixture.articleDocumentService.acceptProposal(lfProp.proposalId)
    expect(lfAccepted.file.content).toContain("Prefix A. Repeat this sentence. Suffix A.")
    expect(lfAccepted.file.content).toContain("Prefix B. Updated second LF. Suffix B.")

    // Multi-line LF selection targeting a CRLF file works identically (NEW-9) and respects occurrenceIndex: 1.
    const crlfMultiLineContent = [
      "# Repeats",
      "",
      "## First",
      "",
      "Line one.",
      "Line two.",
      "",
      "## Second",
      "",
      "Line one.",
      "Line two.",
      "",
    ].join("\r\n")
    await fixture.workspaceService.writeFile("posts/crlf.md", crlfMultiLineContent)

    const crlfMultiLine = await fixture.articleDocumentService.proposeSelectionEdit({
      articlePath: "posts/crlf.md",
      originalText: "Line one.\nLine two.",
      replacementText: "Updated one.\nUpdated two.",
      rationale: "CRLF parity with occurrenceIndex",
      occurrenceIndex: 1,
    })
    expect(crlfMultiLine.occurrenceIndex).toBe(1)
    const crlfMultiLineAccepted = await fixture.articleDocumentService.acceptProposal(crlfMultiLine.proposalId)
    expect(crlfMultiLineAccepted.file.content).toContain("## First\r\n\r\nLine one.\r\nLine two.\r\n")
    expect(crlfMultiLineAccepted.file.content).toContain("## Second\r\n\r\nUpdated one.\r\nUpdated two.\r\n")

    // Disambiguation via surroundingContext also works cleanly on CRLF files.
    await fixture.workspaceService.writeFile("posts/crlf.md", crlfContent)
    const crlfContextProp = await fixture.articleDocumentService.proposeSelectionEdit({
      articlePath: "posts/crlf.md",
      originalText: "Repeat this sentence.",
      replacementText: "Updated via CRLF context.",
      rationale: "Target second match via context",
      surroundingContext: "Prefix B. Repeat this sentence.",
    })
    const crlfAccepted = await fixture.articleDocumentService.acceptProposal(crlfContextProp.proposalId)
    expect(crlfAccepted.file.content).toContain("Prefix A. Repeat this sentence. Suffix A.\r\n")
    expect(crlfAccepted.file.content).toContain("Prefix B. Updated via CRLF context. Suffix B.\r\n")

    // Direct legacy proposal without occurrenceIndex fails with 409 PROPOSAL_AMBIGUOUS when multiple matches exist.
    const article = await fixture.articleStore.ensureSidecar("posts/lf.md")
    await fixture.workspaceService.writeFile("posts/lf.md", lfContent)
    const legacyAmbiguous = await fixture.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: "posts/lf.md",
      kind: "selection",
      nodeId: null,
      originalText: "Repeat this sentence.",
      proposedText: "Should reject",
      rationale: "Legacy ambiguous",
    })
    await expect(fixture.articleDocumentService.acceptProposal(legacyAmbiguous.id)).rejects.toMatchObject({
      statusCode: 409,
      code: "PROPOSAL_AMBIGUOUS",
    })
  })

  it("enforces blueprint expectedRevision 409, serializes UI+MCP blueprint edits, remaps proposals on move/delete, and writes workspace.json once (H11)", async () => {
    const fixture = await createEngineFixture()
    await fixture.workspaceService.createFile("posts/outline.md", "# Outline\n\n## One\n\nAlpha.\n")

    const initial = await fixture.articleDocumentService.getArticle("posts/outline.md")
    const firstSave = await fixture.articleDocumentService.updateBlueprint({
      path: "posts/outline.md",
      nodes: initial.sidecar.nodes,
      thesis: "First thesis",
      expectedRevision: initial.revision,
    })
    expect(firstSave.revision).not.toBe(initial.revision)

    // Stale expectedRevision returns HTTP 409 BLUEPRINT_CONFLICT over HTTP and service.
    const staleRes = await fetch(`${fixture.baseUrl}/api/article/blueprint`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Loreloom-Client": "1" },
      body: JSON.stringify({
        path: "posts/outline.md",
        nodes: firstSave.sidecar.nodes,
        thesis: "Stale overwrite",
        expectedRevision: initial.revision,
      }),
    })
    expect(staleRes.status).toBe(409)
    const staleBody = (await staleRes.json()) as ApiErrorResponse
    expect(staleBody.code).toBe("BLUEPRINT_CONFLICT")

    // Concurrent UI updateBlueprint (with expectedRevision) and MCP applyBlueprintOperations never silently lose updates.
    const [uiOutcome, mcpOutcome] = await Promise.allSettled([
      fixture.articleDocumentService.updateBlueprint({
        path: "posts/outline.md",
        nodes: firstSave.sidecar.nodes,
        thesis: "UI thesis",
        expectedRevision: firstSave.revision,
      }),
      fixture.articleDocumentService.applyBlueprintOperations("posts/outline.md", [
        { op: "add", id: "sec_mcp_added", title: "Added by MCP", prompt: "Explain MCP atomicity" },
      ]),
    ])
    expect(mcpOutcome.status).toBe("fulfilled")
    const uiOutcomeSummary =
      uiOutcome.status === "fulfilled"
        ? { outcome: "fulfilled" }
        : {
            outcome: "conflict",
            statusCode: (uiOutcome.reason as { statusCode?: number }).statusCode,
            code: (uiOutcome.reason as { code?: string }).code,
          }
    expect(uiOutcomeSummary).toEqual(
      uiOutcome.status === "fulfilled"
        ? { outcome: "fulfilled" }
        : { outcome: "conflict", statusCode: 409, code: "BLUEPRINT_CONFLICT" }
    )
    // Two concurrent MCP operations serialize cleanly and preserve both additions.
    await Promise.all([
      fixture.articleDocumentService.applyBlueprintOperations("posts/outline.md", [
        { op: "add", id: "sec_mcp_two", title: "Second MCP Node", prompt: "Second" },
      ]),
      fixture.articleDocumentService.applyBlueprintOperations("posts/outline.md", [
        { op: "add", id: "sec_mcp_three", title: "Third MCP Node", prompt: "Third" },
      ]),
    ])
    const finalArticle = await fixture.articleDocumentService.getArticle("posts/outline.md")
    expect(finalArticle.sidecar.nodes.map(node => node.id)).toContain("sec_mcp_added")
    expect(finalArticle.sidecar.nodes.map(node => node.id)).toContain("sec_mcp_two")
    expect(finalArticle.sidecar.nodes.map(node => node.id)).toContain("sec_mcp_three")

    // Create a pending proposal, rename the article, verify workspace.json written ONCE and proposal remapped cleanly.
    const pendingProp = await fixture.articleDocumentService.proposeSectionEdit({
      articlePath: "posts/outline.md",
      nodeId: "sec_mcp_added",
      markdown: "## Added by MCP\n\nMCP section prose.",
      rationale: "Draft added node",
    })

    let writeConfigCalls = 0
    const origWriteConfig = fixture.workspaceService.writeWorkspaceConfig.bind(fixture.workspaceService)
    vi.spyOn(fixture.workspaceService, "writeWorkspaceConfig").mockImplementation(async config => {
      writeConfigCalls += 1
      return origWriteConfig(config)
    })
    await fixture.workspaceService.moveEntry("posts/outline.md", "posts/renamed-outline.md")
    expect(writeConfigCalls).toBe(1)

    const remappedProp = fixture.proposalStore.getProposal(pendingProp.proposalId)
    expect(remappedProp?.filePath).toBe("posts/renamed-outline.md")

    const accepted = await fixture.articleDocumentService.acceptProposal(pendingProp.proposalId)
    expect(accepted.file.path).toBe("posts/renamed-outline.md")
    expect(accepted.file.content).toContain("MCP section prose.")

    // Create another proposal and delete the article -> proposals are cleaned up from memory and disk.
    const secondProp = await fixture.articleDocumentService.proposeSelectionEdit({
      articlePath: "posts/renamed-outline.md",
      originalText: "Alpha.",
      replacementText: "Alpha revised.",
      rationale: "Tweak Alpha",
    })
    await fixture.workspaceService.deleteEntry("posts/renamed-outline.md")
    expect(fixture.proposalStore.getProposal(secondProp.proposalId)).toBeNull()
    expect(await fixture.proposalStore.findProposal(secondProp.proposalId)).toBeNull()
    const proposalFiles = await fixture.workspaceService.listInternalDir(".loreloom/proposals")
    expect(proposalFiles).toEqual([])
  })

  it("marks proposal accepted and returns historyWarning when HistoryService.commitFile fails (L1)", async () => {
    const fixture = await createEngineFixture()
    await fixture.workspaceService.createFile("posts/resilient.md", "# Resilient\n\n## Body\n\nOriginal prose.\n")
    const article = await fixture.articleStore.ensureSidecar("posts/resilient.md")
    const bodyNode = article.sidecar.nodes[0]!

    const created = await fixture.articleDocumentService.proposeSectionEdit({
      articlePath: "posts/resilient.md",
      nodeId: bodyNode.id,
      markdown: "## Body\n\nUpdated prose despite git error.",
      rationale: "Test L1 resilience",
    })

    vi.spyOn(fixture.historyService, "commitFile").mockRejectedValueOnce(new Error("Simulated git index lock failure"))

    const accepted = await fixture.articleDocumentService.acceptProposal(created.proposalId)
    expect(accepted.proposal.status).toBe("accepted")
    expect(accepted.file.content).toContain("Updated prose despite git error.")
    expect(accepted.historyEntry).toBeNull()
    expect(accepted.historyWarning).toContain("Simulated git index lock failure")
    expect(fixture.proposalStore.getProposal(created.proposalId)?.status).toBe("accepted")
  })

  it("supersedes older pending section proposals for the same nodeId on repeat proposeSectionEdit calls", async () => {
    const fixture = await createEngineFixture()
    await fixture.workspaceService.createFile("posts/dedupe.md", "# Dedupe\n\n## Intro\n\nOriginal.\n")
    const article = await fixture.articleStore.ensureSidecar("posts/dedupe.md")
    const introNode = article.sidecar.nodes[0]!

    const first = await fixture.articleDocumentService.proposeSectionEdit({
      articlePath: "posts/dedupe.md",
      nodeId: introNode.id,
      markdown: "## Intro\n\nFirst attempt.",
      rationale: "First pass",
    })
    const second = await fixture.articleDocumentService.proposeSectionEdit({
      articlePath: "posts/dedupe.md",
      nodeId: introNode.id,
      markdown: "## Intro\n\nSecond attempt.",
      rationale: "Second pass",
    })

    const pending = await fixture.articleDocumentService.listProposals("posts/dedupe.md", "pending")
    expect(pending.proposals.map(p => p.id)).toEqual([second.proposalId])
    expect(fixture.proposalStore.getProposal(first.proposalId)?.status).toBe("rejected")
  })

  it("completes concurrent reorderDraft and restoreRevision without deadlocking and reconciles once per save (NEW-6)", async () => {
    const fixture = await createEngineFixture()
    const v1 = "# Concurrency\n\n## First\n\nOne.\n\n## Second\n\nTwo.\n"
    await fixture.workspaceService.createFile("posts/race.md", v1)
    const checkpoint = await fixture.historyService.commitFile("posts/race.md", "Baseline")

    const article = await fixture.articleDocumentService.getArticle("posts/race.md")
    const [first, second] = article.sidecar.nodes
    await fixture.articleDocumentService.updateBlueprint({
      path: "posts/race.md",
      nodes: [
        { ...second!, order: 0 },
        { ...first!, order: 1 },
      ],
    })

    // Fire overlapping reorderDraft and restoreRevision concurrently — strict lock DAG guarantees no deadlock.
    const [reorderOutcome, restoreOutcome] = await Promise.all([
      fixture.articleDocumentService.reorderDraft({ path: "posts/race.md" }),
      fixture.articleDocumentService.restoreRevision({ path: "posts/race.md", sha: checkpoint.sha! }),
    ])
    expect(reorderOutcome.file.path).toBe("posts/race.md")
    expect(restoreOutcome.file.path).toBe("posts/race.md")

    // Verify saveDraft runs SectionReconciler.reconcile exactly ONCE (not duplicated by file:written listener).
    let reconcileCalls = 0
    const origReconcile = fixture.sectionReconciler.reconcile.bind(fixture.sectionReconciler)
    vi.spyOn(fixture.sectionReconciler, "reconcile").mockImplementation((...args) => {
      reconcileCalls += 1
      return origReconcile(...args)
    })
    await fixture.articleDocumentService.saveDraft({
      path: "posts/race.md",
      content: "# Concurrency\n\n## First\n\nOne updated.\n\n## Second\n\nTwo.\n",
      saveSource: "autosave",
    })
    expect(reconcileCalls).toBe(1)
  })

  it("rejects PUT /api/workspace/file with mismatched workspacePath returning 409 WORKSPACE_MISMATCH (H3 server)", async () => {
    const fixture = await createEngineFixture()
    const original = "# Protected\n\nDo not clobber across workspaces.\n"
    await fixture.workspaceService.createFile("posts/guard.md", original)

    const res = await fetch(`${fixture.baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Loreloom-Client": "1" },
      body: JSON.stringify({
        path: "posts/guard.md",
        content: "# Clobbered from old workspace\n",
        workspacePath: fixture.otherWorkspaceDir,
      }),
    })
    expect(res.status).toBe(409)
    const body = (await res.json()) as ApiErrorResponse
    expect(body.code).toBe("WORKSPACE_MISMATCH")
    expect(await fs.readFile(path.join(fixture.workspaceDir, "posts/guard.md"), "utf8")).toBe(original)

    // Matching workspacePath succeeds normally.
    const okRes = await fetch(`${fixture.baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Loreloom-Client": "1" },
      body: JSON.stringify({
        path: "posts/guard.md",
        content: "# Legitimate update\n",
        workspacePath: fixture.workspaceDir,
      }),
    })
    expect(okRes.status).toBe(200)
    expect(await fs.readFile(path.join(fixture.workspaceDir, "posts/guard.md"), "utf8")).toBe("# Legitimate update\n")
  })

  it("suppresses echoing chokidar workspace:changed events for self-writes while still reporting external edits (§6-S4)", async () => {
    const fixture = await createEngineFixture({ watchDebounceMs: 60, watchAwaitWriteFinishMs: 30 })
    await fixture.workspaceService.createFile("posts/echo.md", "# Echo Test\n\nInitial.\n")

    // Wait for any initial creation watcher chatter to settle.
    await new Promise(resolve => setTimeout(resolve, 200))
    fixture.workspaceEvents.length = 0

    // Self-write via ArticleDocumentService.saveDraft should NOT emit workspace:changed for posts/echo.md.
    await fixture.articleDocumentService.saveDraft({
      path: "posts/echo.md",
      content: "# Echo Test\n\nSaved by Loreloom.\n",
      saveSource: "autosave",
    })
    await new Promise(resolve => setTimeout(resolve, 260))
    const selfEchoPaths = fixture.workspaceEvents.flatMap(batch => batch.events.map(item => item.path))
    expect(selfEchoPaths).not.toContain("posts/echo.md")

    // External edit with different content hash MUST emit workspace:changed.
    let resolveExternal: (() => void) | null = null
    const externalDetected = new Promise<void>(resolve => {
      resolveExternal = resolve
    })
    const unsub = fixture.workspaceService.subscribe(event => {
      if (event.type === "files:changed" && event.payload.events.some(item => item.path === "posts/echo.md")) {
        resolveExternal?.()
      }
    })
    try {
      await fs.writeFile(
        path.join(fixture.workspaceDir, "posts/echo.md"),
        "# Echo Test\n\nEdited externally.\n",
        "utf8"
      )
      await Promise.race([
        externalDetected,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for external edit notification")), 4000)
        ),
      ])
    } finally {
      unsub()
    }
  })

  it("supports plain-folder Markdown editing and in-memory selection proposals without creating .loreloom/", async () => {
    const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-plain-doc-"))
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-plain-cfg-"))
    await fs.writeFile(path.join(plainDir, "notes.md"), "# Notes\n\nOriginal plain line.\n", "utf8")

    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
      watchDebounceMs: 20,
      watchAwaitWriteFinishMs: 0,
    })
    const articleStore = new ArticleStore({ workspaceService, sseHub })
    const historyService = new HistoryService({
      workspaceService,
      sseHub,
      historyOwnersPath: path.join(configDir, "history-owners.json"),
    })
    const proposalStore = new ProposalStore({ workspaceService, sseHub })
    const articleDocumentService = new ArticleDocumentService({
      workspaceService,
      articleStore,
      proposalStore,
      historyService,
      sseHub,
    })

    try {
      const opened = await workspaceService.openWorkspace(plainDir)
      expect(opened.workspace).toMatchObject({ initialized: false })

      // Saving a draft must not create `.loreloom/` or `.loreloom/history.git`.
      const saved = await articleDocumentService.saveDraft({
        path: "notes.md",
        content: "# Notes\n\nManually edited line.\n",
        saveSource: "manual",
      })
      expect(saved.content).toBe("# Notes\n\nManually edited line.\n")
      await expect(fs.access(path.join(plainDir, ".loreloom"))).rejects.toMatchObject({ code: "ENOENT" })

      // Workspace-only features reject with 409 WORKSPACE_NOT_INITIALIZED without creating `.loreloom/`.
      await expect(articleDocumentService.updateBlueprint({ path: "notes.md", nodes: [] })).rejects.toMatchObject({
        statusCode: 409,
        code: "WORKSPACE_NOT_INITIALIZED",
      })
      await expect(articleDocumentService.updateContext("notes.md", [])).rejects.toMatchObject({
        statusCode: 409,
        code: "WORKSPACE_NOT_INITIALIZED",
      })
      await expect(articleDocumentService.checkpointHistory("notes.md", "Save")).rejects.toMatchObject({
        statusCode: 409,
        code: "WORKSPACE_NOT_INITIALIZED",
      })
      await expect(articleDocumentService.getBlueprintView("notes.md")).rejects.toMatchObject({
        statusCode: 409,
        code: "WORKSPACE_NOT_INITIALIZED",
      })
      expect(await articleDocumentService.listHistory("notes.md")).toEqual({ path: "notes.md", entries: [] })

      // Selection proposals work purely in memory and apply cleanly without creating `.loreloom/`.
      const proposed = await articleDocumentService.proposeSelectionEdit({
        articlePath: "notes.md",
        originalText: "Manually edited line.",
        replacementText: "Tightened prose line.",
        rationale: "Tighten phrasing",
      })
      expect(proposed.articleId).toBeNull()
      expect(proposed.status).toBe("pending")
      await expect(fs.access(path.join(plainDir, ".loreloom"))).rejects.toMatchObject({ code: "ENOENT" })

      const listed = await articleDocumentService.listProposals("notes.md", "pending")
      expect(listed.proposals).toHaveLength(1)

      const accepted = await articleDocumentService.acceptProposal(proposed.proposalId)
      expect(accepted.file.content).toBe("# Notes\n\nTightened prose line.\n")
      expect(accepted.historyEntry).toBeNull()
      expect(accepted.article.persisted).toBe(false)
      await expect(fs.access(path.join(plainDir, ".loreloom"))).rejects.toMatchObject({ code: "ENOENT" })

      // Initializing unlocks Blueprint and History in place.
      const initialized = await workspaceService.initializeWorkspace()
      expect(initialized.workspace).toMatchObject({ initialized: true })
      const checkpoint = await articleDocumentService.checkpointHistory("notes.md", "Initial workspace checkpoint")
      expect(checkpoint).toMatchObject({ committed: true })
    } finally {
      proposalStore.dispose()
      historyService.dispose()
      articleStore.dispose()
      await workspaceService.close()
      sseHub.closeAll()
      await fs.rm(plainDir, { recursive: true, force: true })
      await fs.rm(configDir, { recursive: true, force: true })
    }
  })

  it("atomically deletes linked Blueprint sections + descendants from .md with History checkpoint, removes empty stubs cleanly, and leaves .md untouched for unlinked nodes", async () => {
    const fixture = await createEngineFixture()
    const initialContent = [
      "---",
      "title: Delete Test",
      "---",
      "",
      "# Delete Test",
      "",
      "<!-- section: Empty Marker -->",
      "",
      "## Keep Me",
      "",
      "Retained prose.",
      "",
      "## Remove Branch",
      "",
      "Parent prose.",
      "",
      "### Nested Child",
      "",
      "Child prose.",
      "",
      "## Empty Stub",
      "",
    ].join("\r\n")

    await fixture.workspaceService.createFile("posts/delete.md", initialContent)
    const initial = await fixture.articleDocumentService.getArticle("posts/delete.md")

    // Add an unlinked Blueprint-only node and verify deleting it does not modify `.md`.
    const withUnlinked = await fixture.articleDocumentService.updateBlueprint({
      path: "posts/delete.md",
      nodes: [
        ...initial.sidecar.nodes,
        {
          id: "sec_unlinked_only",
          parentId: null,
          order: 99,
          title: "Unlinked Card",
          prompt: "Draft later",
          status: "empty",
          anchor: null,
        },
      ],
      expectedRevision: initial.revision,
    })

    const deletedUnlinked = await fixture.articleDocumentService.deleteSection({
      path: "posts/delete.md",
      nodeId: "sec_unlinked_only",
      expectedRevision: withUnlinked.revision,
    })
    expect(deletedUnlinked.changed).toBe(false)
    expect(deletedUnlinked.file.content).toBe(initialContent)
    expect(deletedUnlinked.article.sidecar.nodes.some(node => node.id === "sec_unlinked_only")).toBe(false)

    // Delete empty linked heading stub and empty `<!-- section: -->` stub — auto-sync must never resurrect them.
    const emptyStubNode = deletedUnlinked.article.sidecar.nodes.find(node => node.title === "Empty Stub")
    expect(emptyStubNode).toBeDefined()
    const afterStub = await fixture.articleDocumentService.deleteSection({
      path: "posts/delete.md",
      nodeId: emptyStubNode!.id,
      expectedRevision: deletedUnlinked.article.revision,
    })
    expect(afterStub).toMatchObject({ changed: true })
    expect(afterStub.file.content).not.toContain("## Empty Stub")

    const emptyMarkerNode = afterStub.article.sidecar.nodes.find(node => node.title === "Empty Marker")
    expect(emptyMarkerNode).toBeDefined()
    const afterMarker = await fixture.articleDocumentService.deleteSection({
      path: "posts/delete.md",
      nodeId: emptyMarkerNode!.id,
      expectedRevision: afterStub.article.revision,
    })
    expect(afterMarker).toMatchObject({ changed: true })
    expect(afterMarker.file.content).not.toContain("<!-- section: Empty Marker -->")

    // Delete linked branch with prose via HTTP route -> removes parent + child prose, preserves frontmatter & CRLF, records History commit.
    const branchNode = afterMarker.article.sidecar.nodes.find(node => node.title === "Remove Branch")
    expect(branchNode).toBeDefined()
    const deleteRes = await fetch(`${fixture.baseUrl}/api/article/delete-section`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Loreloom-Client": "1" },
      body: JSON.stringify({
        path: "posts/delete.md",
        nodeId: branchNode!.id,
        expectedHash: afterMarker.file.hash,
        expectedRevision: afterMarker.article.revision,
      }),
    })
    expect(deleteRes.status).toBe(200)
    const deletedBranch = (await deleteRes.json()) as {
      changed: boolean
      file: { content: string }
      article: { sidecar: { nodes: Array<{ title: string }> } }
    }
    expect(deletedBranch).toMatchObject({ changed: true })
    expect(deletedBranch.file.content).toContain("---\r\ntitle: Delete Test\r\n---")
    expect(deletedBranch.file.content).toContain("## Keep Me\r\n\r\nRetained prose.")
    expect(deletedBranch.file.content).not.toContain("Remove Branch")
    expect(deletedBranch.file.content).not.toContain("Nested Child")
    expect(deletedBranch.file.content.replace(/\r\n/g, "")).not.toContain("\n")
    expect(deletedBranch.article.sidecar.nodes.map(node => node.title)).toEqual(["Keep Me"])

    // Re-reconciling from disk never resurrects any deleted section, and History captured the delete commit.
    const reconciled = await fixture.articleDocumentService.reconcileArticle("posts/delete.md")
    expect(reconciled.sidecar.nodes.map(node => node.title)).toEqual(["Keep Me"])
    const history = await fixture.articleDocumentService.listHistory("posts/delete.md")
    expect(history.entries.map(entry => entry.message)).toContain("Delete section: Remove Branch")
  })
})
