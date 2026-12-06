import fs from "node:fs/promises"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { helpArticles } from "../../shared/help.js"
import { LORELOOM_MCP_WORKSPACE_HEADER, LoreloomMcpServer } from "./mcp-server.js"
import { SkillsService } from "../studio/skills-service.js"
import { connectInMemoryMcpClient, extractMcpToolText } from "../test-utils/mcp-harness.js"
import { createCleanupStack, createTempWorkspaceHarness, startTestHttpServer } from "../test-utils/server-harness.js"

const SAMPLE_LAUNCH_MD = [
  "# Launching Loreloom",
  "",
  "## Why Local First",
  "",
  "Writers deserve plain Markdown files that work in every editor.",
  "",
  "### Zero Frontmatter Lock-in",
  "",
  "All studio metadata lives inside .loreloom/ so files stay portable.",
  "",
  "## Next Steps",
  "",
  "Try drafting your next post with Blueprint sections.",
  "",
].join("\n")

const DEFAULT_FILES: Record<string, string> = {
  "context/voice.md": "# Brand Voice\n\nWrite directly with concrete examples.\n",
  "context/product.md": "# Loreloom Product\n\nLocal-first Markdown writing studio with Blueprint trees.\n",
  "posts/launch.md": SAMPLE_LAUNCH_MD,
}

describe("LoreloomMcpServer tools, skills gate, Bearer auth, and workspace fencing", () => {
  const cleanups = createCleanupStack()

  afterEach(async () => {
    await cleanups.run()
  })

  it("exposes all 8 MCP tools and never silently overwrites Markdown files on propose", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-tools-",
      files: DEFAULT_FILES,
      mcpAuthToken: "test-ephemeral-mcp-token",
    })
    cleanups.add(harness.cleanup)

    await harness.articleStore.updateContext("posts/launch.md", ["context"], "Explain why local-first writing wins.")
    const originalDiskMarkdown = await fs.readFile(path.join(harness.workspaceDir, "posts", "launch.md"), "utf8")

    const mcpClient = await connectInMemoryMcpClient(harness.mcpServer, { clientName: "vitest-mcp-tools" })
    cleanups.add(mcpClient.close)

    const toolList = await mcpClient.client.listTools()
    expect(toolList.tools.map(t => t.name).toSorted()).toEqual([
      "get_blueprint",
      "get_section",
      "propose_section_edit",
      "propose_selection_edit",
      "read_help",
      "read_skill",
      "search_help",
      "update_blueprint",
    ])

    // 1. get_blueprint
    const bpJson = await mcpClient.callToolJson<{
      thesis: string
      resolvedContextFiles: string[]
      nodes: Array<{ id: string; title: string; parentId: string | null }>
    }>("get_blueprint", { articlePath: "posts/launch.md" })
    expect(bpJson.thesis).toBe("Explain why local-first writing wins.")
    expect(bpJson.resolvedContextFiles).toEqual(["context/product.md", "context/voice.md"])
    expect(bpJson.nodes.map(n => n.title)).toEqual(["Why Local First", "Zero Frontmatter Lock-in", "Next Steps"])

    const firstNodeId = bpJson.nodes[0]!.id
    const secondNodeId = bpJson.nodes[1]!.id

    // 2. get_section
    const secJson = await mcpClient.callToolJson<{
      title: string
      parent: { id: string; title: string } | null
      markdown: string
    }>("get_section", { articlePath: "posts/launch.md", nodeId: secondNodeId })
    expect(secJson.title).toBe("Zero Frontmatter Lock-in")
    expect(secJson.parent?.id).toBe(firstNodeId)
    expect(secJson.markdown).toContain("All studio metadata lives inside .loreloom/")

    // 3. propose_section_edit
    harness.clearEvents()
    const propSecJson = await mcpClient.callToolJson<{
      proposalId: string
      status: string
      kind: string
    }>("propose_section_edit", {
      articlePath: "posts/launch.md",
      nodeId: firstNodeId,
      markdown: "## Why Local First\n\nYour writing belongs in plain Markdown files on your disk, forever.",
      rationale: "Make the opening punchier and clearer.",
    })
    expect(propSecJson).toMatchObject({ status: "pending", kind: "section" })
    expect(harness.proposalStore.getProposal(propSecJson.proposalId)?.proposedText).toContain(
      "plain Markdown files on your disk, forever."
    )
    expect(harness.events.map(item => item.event)).toContain("proposal:created")

    // 4. propose_selection_edit
    const goodSelJson = await mcpClient.callToolJson<{
      proposalId: string
      matchCount: number
    }>("propose_selection_edit", {
      articlePath: "posts/launch.md",
      originalText: "All studio metadata lives inside .loreloom/ so files stay portable.",
      replacementText: "Studio metadata stays isolated inside `.loreloom/`, keeping every Markdown file portable.",
      rationale: "Highlight .loreloom/ with inline code formatting.",
    })
    expect(goodSelJson.matchCount).toBe(1)
    expect(harness.proposalStore.getProposal(goodSelJson.proposalId)?.kind).toBe("selection")

    // Verify disk file was NEVER modified by any proposal tool.
    const diskAfterPropose = await fs.readFile(path.join(harness.workspaceDir, "posts", "launch.md"), "utf8")
    expect(diskAfterPropose).toBe(originalDiskMarkdown)
  })

  it("supports update_blueprint add, update, move, remove (removeChildren true vs false), and rejects cyclic moves", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-update-bp-",
      files: DEFAULT_FILES,
    })
    cleanups.add(harness.cleanup)
    await harness.articleStore.ensureSidecar("posts/launch.md")

    const mcpClient = await connectInMemoryMcpClient(harness.mcpServer)
    cleanups.add(mcpClient.close)

    const initial = await mcpClient.callToolJson<{
      nodes: Array<{ id: string; title: string; parentId: string | null }>
    }>("get_blueprint", { articlePath: "posts/launch.md" })
    const firstNodeId = initial.nodes[0]!.id
    const secondNodeId = initial.nodes[1]!.id

    // Add, update, and move operations broadcast article:updated.
    harness.clearEvents()
    const updated = await mcpClient.callToolJson<{
      thesis: string
      nodes: Array<{ id: string; title: string; prompt: string; parentId: string | null }>
    }>("update_blueprint", {
      articlePath: "posts/launch.md",
      thesis: "Updated thesis via MCP",
      operations: [
        {
          op: "add",
          id: "sec_custom_faq",
          parentId: null,
          title: "FAQ",
          prompt: "Answer common reader questions.",
        },
        {
          op: "add",
          id: "sec_faq_child",
          parentId: "sec_custom_faq",
          title: "Offline Support",
          prompt: "Explain offline capabilities.",
        },
        {
          op: "update",
          nodeId: firstNodeId,
          prompt: "Emphasize long-term portability and speed.",
        },
        {
          op: "move",
          nodeId: "sec_custom_faq",
          parentId: null,
          order: 0,
        },
      ],
    })
    expect(updated.thesis).toBe("Updated thesis via MCP")
    expect(updated.nodes[0]?.id).toBe("sec_custom_faq")
    expect(updated.nodes.find(n => n.id === firstNodeId)?.prompt).toBe("Emphasize long-term portability and speed.")
    expect(harness.events.map(item => item.event)).toContain("article:updated")

    // Reject cyclic move cleanly.
    const cycleRes = await mcpClient.callToolRaw("update_blueprint", {
      articlePath: "posts/launch.md",
      operations: [{ op: "move", nodeId: firstNodeId, parentId: secondNodeId }],
    })
    expect(cycleRes).toMatchObject({ isError: true })

    // Remove with removeChildren: false promotes child to removed node's parent.
    const afterReparent = await mcpClient.callToolJson<{
      nodes: Array<{ id: string; parentId: string | null }>
    }>("update_blueprint", {
      articlePath: "posts/launch.md",
      operations: [{ op: "remove", nodeId: "sec_custom_faq", removeChildren: false }],
    })
    expect(afterReparent.nodes.some(n => n.id === "sec_custom_faq")).toBe(false)
    expect(afterReparent.nodes.find(n => n.id === "sec_faq_child")).toMatchObject({
      id: "sec_faq_child",
      parentId: null,
    })

    // Add a subtree and remove with removeChildren: true -> deletes both parent and child.
    await mcpClient.callToolJson("update_blueprint", {
      articlePath: "posts/launch.md",
      operations: [
        { op: "add", id: "sec_parent_drop", parentId: null, title: "Drop Parent" },
        { op: "add", id: "sec_child_drop", parentId: "sec_parent_drop", title: "Drop Child" },
      ],
    })
    const afterCascade = await mcpClient.callToolJson<{
      nodes: Array<{ id: string }>
    }>("update_blueprint", {
      articlePath: "posts/launch.md",
      operations: [{ op: "remove", nodeId: "sec_parent_drop", removeChildren: true }],
    })
    expect(afterCascade.nodes.some(n => n.id === "sec_parent_drop")).toBe(false)
    expect(afterCascade.nodes.some(n => n.id === "sec_child_drop")).toBe(false)
  })

  it("auto-prepends the target section heading in propose_section_edit when omitted while preserving explicit headings", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-heading-",
      files: DEFAULT_FILES,
    })
    cleanups.add(harness.cleanup)
    await harness.articleStore.ensureSidecar("posts/launch.md")

    const mcpClient = await connectInMemoryMcpClient(harness.mcpServer)
    cleanups.add(mcpClient.close)

    const bpJson = await mcpClient.callToolJson<{
      nodes: Array<{ id: string; title: string; headingLevel: number }>
    }>("get_blueprint", { articlePath: "posts/launch.md" })
    const h2Node = bpJson.nodes[0]!
    const h3ChildNode = bpJson.nodes[1]!
    expect(h3ChildNode.title).toBe("Zero Frontmatter Lock-in")
    expect(h3ChildNode.headingLevel).toBe(3)

    // 1. Body-only Markdown for an existing H3 section auto-prepends its exact `### ...` heading line.
    const bodyOnlyJson = await mcpClient.callToolJson<{ proposalId: string }>("propose_section_edit", {
      articlePath: "posts/launch.md",
      nodeId: h3ChildNode.id,
      markdown: "Studio sidecars stay inside `.loreloom/`, leaving every `.md` file clean and portable.",
      rationale: "Tighten body prose without repeating the heading.",
    })
    expect(harness.proposalStore.getProposal(bodyOnlyJson.proposalId)?.proposedText).toBe(
      "### Zero Frontmatter Lock-in\n\nStudio sidecars stay inside `.loreloom/`, leaving every `.md` file clean and portable."
    )

    // 2. Body-only Markdown for a newly planned unanchored H3 subsection uses its tree heading level.
    await mcpClient.callToolJson("update_blueprint", {
      articlePath: "posts/launch.md",
      operations: [
        {
          op: "add",
          id: "sec_planned_child",
          parentId: h2Node.id,
          title: "Git-Friendly Diffs",
          prompt: "Explain why section-isolated diffs keep git history clean.",
        },
      ],
    })
    const unanchoredJson = await mcpClient.callToolJson<{ proposalId: string }>("propose_section_edit", {
      articlePath: "posts/launch.md",
      nodeId: "sec_planned_child",
      markdown: "Only approved section blocks change on disk, keeping every `git diff` surgical.",
      rationale: "Draft planned subsection prose.",
    })
    expect(harness.proposalStore.getProposal(unanchoredJson.proposalId)?.proposedText).toBe(
      "### Git-Friendly Diffs\n\nOnly approved section blocks change on disk, keeping every `git diff` surgical."
    )

    // 3. Explicit leading ATX heading is preserved verbatim without duplication or rewriting.
    const explicitMarkdown = "## Why Local First — Revised\n\nPlain Markdown files stay durable across tools.\n"
    const explicitJson = await mcpClient.callToolJson<{ proposalId: string }>("propose_section_edit", {
      articlePath: "posts/launch.md",
      nodeId: h2Node.id,
      markdown: explicitMarkdown,
      rationale: "Revise heading and body explicitly.",
    })
    expect(harness.proposalStore.getProposal(explicitJson.proposalId)?.proposedText).toBe(explicitMarkdown)
  })

  it("validates propose_selection_edit for not-found and ambiguous multi-match selections", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-selection-",
      files: {
        "posts/dup.md": "# Duplicated\n\nRepeated phrase.\n\n## Section\n\nRepeated phrase.\n",
      },
    })
    cleanups.add(harness.cleanup)

    const mcpClient = await connectInMemoryMcpClient(harness.mcpServer)
    cleanups.add(mcpClient.close)

    const notFoundRes = await mcpClient.callToolRaw("propose_selection_edit", {
      articlePath: "posts/dup.md",
      originalText: "This text definitely does not exist",
      replacementText: "Replacement",
      rationale: "Should fail not-found validation.",
    })
    expect(notFoundRes).toMatchObject({ isError: true })

    const ambiguousRes = await mcpClient.callToolRaw("propose_selection_edit", {
      articlePath: "posts/dup.md",
      originalText: "Repeated phrase.",
      replacementText: "Unique replacement.",
      rationale: "Should reject ambiguous multi-match.",
    })
    expect(ambiguousRes).toMatchObject({ isError: true })
    expect(extractMcpToolText(ambiguousRes)).toMatch(/multiple|occurrences|2/i)
  })

  it("returns full blueprint prose, preamble, and wordCount by default in get_blueprint and omits prose when includeProse is false", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-blueprint-",
      files: {
        ...DEFAULT_FILES,
        "posts/launch.md": [
          "# Launching Loreloom",
          "",
          "An opening deck introducing the studio before section headings begin.",
          "",
          "## Why Local First",
          "",
          "Writers deserve plain Markdown files that work in every editor.",
          "",
          "### Zero Frontmatter Lock-in",
          "",
          "All studio metadata lives inside .loreloom/ so files stay portable.",
          "",
        ].join("\n"),
      },
    })
    cleanups.add(harness.cleanup)
    await harness.articleStore.updateContext("posts/launch.md", ["context"], "Local-first writing wins.")

    const mcpClient = await connectInMemoryMcpClient(harness.mcpServer)
    cleanups.add(mcpClient.close)

    await mcpClient.callToolJson("update_blueprint", {
      articlePath: "posts/launch.md",
      operations: [
        {
          op: "add",
          id: "sec_planned_outro",
          parentId: null,
          title: "Closing Callout",
          prompt: "Summarize the reader takeaway.",
        },
      ],
    })

    // 1. Default call (`includeProse` omitted -> defaults to true) returns full prose + preamble in one shot.
    const fullJson = await mcpClient.callToolJson<{
      articleTitle: string | null
      thesis: string
      preamble?: string
      contextPaths: string[]
      resolvedContextFiles: string[]
      nodes: Array<{
        id: string
        title: string
        headingLevel: number
        headingText?: string
        startLine: number | null
        endLine: number | null
        markdown?: string
        body?: string
        wordCount?: number
      }>
    }>("get_blueprint", { articlePath: "posts/launch.md" })

    expect(fullJson.articleTitle).toBe("Launching Loreloom")
    expect(fullJson.thesis).toBe("Local-first writing wins.")
    expect(fullJson.preamble).toBe("An opening deck introducing the studio before section headings begin.")
    expect(fullJson.contextPaths).toEqual(["context"])
    expect(fullJson.resolvedContextFiles).toEqual(["context/product.md", "context/voice.md"])
    expect(fullJson.nodes).toHaveLength(3)

    expect(fullJson.nodes[0]).toMatchObject({
      title: "Why Local First",
      headingLevel: 2,
      headingText: "Why Local First",
      startLine: 5,
      endLine: 7,
      markdown: "## Why Local First\n\nWriters deserve plain Markdown files that work in every editor.",
      body: "Writers deserve plain Markdown files that work in every editor.",
      wordCount: 10,
    })
    expect(fullJson.nodes[2]).toMatchObject({
      id: "sec_planned_outro",
      headingText: "Closing Callout",
      startLine: null,
      endLine: null,
      markdown: "",
      body: "",
      wordCount: 0,
    })

    // 2. Explicit `includeProse: false` returns a lightweight outline without prose fields.
    const outlineJson = await mcpClient.callToolJson<
      Record<string, unknown> & { nodes: Array<Record<string, unknown>> }
    >("get_blueprint", { articlePath: "posts/launch.md", includeProse: false })

    expect("preamble" in outlineJson).toBe(false)
    expect(outlineJson.nodes).toHaveLength(3)
    for (const node of outlineJson.nodes) {
      expect("markdown" in node).toBe(false)
      expect("body" in node).toBe(false)
      expect("wordCount" in node).toBe(false)
      expect("headingText" in node).toBe(false)
      expect(typeof node.headingLevel).toBe("number")
    }
  })

  it("restricts MCP read_skill strictly to enabled skills", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-skills-",
      files: DEFAULT_FILES,
    })
    cleanups.add(harness.cleanup)

    const managedSkillsDir = path.join(harness.tempRoot, "managed-skills")
    const localSkillsDir = path.join(harness.tempRoot, "local-skills")
    await fs.mkdir(path.join(managedSkillsDir, "anti-ai"), { recursive: true })
    await fs.mkdir(path.join(localSkillsDir, "disabled-local"), { recursive: true })

    await fs.writeFile(
      path.join(managedSkillsDir, "anti-ai", "SKILL.md"),
      "---\nname: Anti-AI Prose\ndescription: Eliminate hollow AI tropes.\n---\n\nNever use 'delve'.\n",
      "utf8"
    )
    await fs.writeFile(
      path.join(localSkillsDir, "disabled-local", "SKILL.md"),
      "---\nname: Disabled Local Skill\ndescription: Must stay disabled.\n---\n\nSECRET_LOCAL_SKILL_BODY\n",
      "utf8"
    )

    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      sseHub: harness.sseHub,
      managedSkillsDir,
      localSkillRoots: [{ dir: localSkillsDir, label: "Local (~/.agents)" }],
    })
    const mcpWithSkills = new LoreloomMcpServer({
      workspaceService: harness.workspaceService,
      articleDocumentService: harness.articleDocumentService,
      skillsService,
      sseHub: harness.sseHub,
    })
    cleanups.add(() => mcpWithSkills.close())

    const mcpClient = await connectInMemoryMcpClient(mcpWithSkills)
    cleanups.add(mcpClient.close)

    const disabledRead = await mcpClient.callToolRaw("read_skill", { skillId: "local:disabled-local" })
    expect(disabledRead).toMatchObject({ isError: true })

    await harness.settingsService.updateSettings({ agent: { enabledSkillIds: ["loreloom:anti-ai"] } })

    const enabledJson = await mcpClient.callToolJson<{ id: string; content: string }>("read_skill", {
      skillId: "loreloom:anti-ai",
    })
    expect(enabledJson.id).toBe("loreloom:anti-ai")
    expect(enabledJson.content).toContain("Never use 'delve'")

    const stillDisabled = await mcpClient.callToolRaw("read_skill", { skillId: "local:disabled-local" })
    expect(stillDisabled).toMatchObject({ isError: true })
  })

  it("serves search_help and read_help from the bundled help wiki behind the workspace fence", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-mcp-help-", files: DEFAULT_FILES })
    cleanups.add(harness.cleanup)

    const mcpClient = await connectInMemoryMcpClient(harness.mcpServer)
    cleanups.add(mcpClient.close)

    const search = await mcpClient.callToolJson<{
      results: Array<{ id: string; title: string; section: string; summary: string }>
      hint: string
    }>("search_help", { query: "how do I review a proposal?" })
    expect(search.results[0]).toMatchObject({
      id: "ai-chat/review-proposals",
      title: "Review proposals",
      section: "AI & chat",
    })
    expect(search.results[0]?.summary).toContain("diffs")
    expect(search.hint).toContain("read_help")

    const listing = await mcpClient.callToolJson<{ results: Array<{ id: string }> }>("search_help", { query: "" })
    expect(listing.results.map(result => result.id)).toEqual(helpArticles.map(article => article.id))

    const read = await mcpClient.callToolJson<{ id: string; title: string; summary: string; content: string }>(
      "read_help",
      { articleId: "ai-chat/review-proposals" }
    )
    expect(read).toMatchObject({
      id: "ai-chat/review-proposals",
      title: "Review proposals",
      section: "AI & chat",
    })
    expect(read.summary).toContain("diffs")
    expect(read.content).toContain("## Accept, reject, or revise")

    const missing = await mcpClient.callToolRaw("read_help", { articleId: "getting-started/ghost" })
    expect(missing).toMatchObject({ isError: true })
    expect(extractMcpToolText(missing)).toMatch(/No help article with id "getting-started\/ghost"/)

    // A call fenced to a different workspace root is refused like every other Loreloom tool.
    const fencedClient = await connectInMemoryMcpClient(harness.mcpServer, {
      serverOptions: { expectedWorkspaceRoot: harness.tempRoot },
    })
    cleanups.add(fencedClient.close)
    const deniedSearch = await fencedClient.callToolRaw("search_help", { query: "proposals" })
    expect(deniedSearch).toMatchObject({ isError: true })
    expect(extractMcpToolText(deniedSearch)).toMatch(/Workspace mismatch/)

    const deniedRead = await fencedClient.callToolRaw("read_help", { articleId: "ai-chat/review-proposals" })
    expect(deniedRead).toMatchObject({ isError: true })
    expect(extractMcpToolText(deniedRead)).toMatch(/Workspace mismatch/)
  })

  it("enforces Bearer auth (missing, wrong, different-length) and X-Loreloom-Workspace fencing over Streamable HTTP", async () => {
    const harnessA = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-http-a-",
      files: DEFAULT_FILES,
      mcpAuthToken: "exact-ephemeral-token-value",
    })
    cleanups.add(harnessA.cleanup)

    const harnessB = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-http-b-",
      openWorkspace: false,
      initializeWorkspace: true,
      files: {
        "posts/launch.md":
          "# Workspace B Launch\r\n\r\n## Why Local First\r\n\r\nWorkspace B content stays isolated.\r\n",
      },
    })
    cleanups.add(harnessB.cleanup)

    const httpHandle = await startTestHttpServer({
      sseHub: harnessA.sseHub,
      workspaceService: harnessA.workspaceService,
      articleStore: harnessA.articleStore,
      historyService: harnessA.historyService,
      proposalStore: harnessA.proposalStore,
      settingsService: harnessA.settingsService,
      articleDocumentService: harnessA.articleDocumentService,
      mcpServer: harnessA.mcpServer,
    })
    cleanups.add(httpHandle.close)

    const mcpHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    }
    const listToolsBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })

    // Missing, wrong same-length, and different-length Bearer tokens -> 401.
    const missingAuthRes = await fetch(`${httpHandle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: listToolsBody,
    })
    expect(missingAuthRes.status).toBe(401)

    const wrongAuthRes = await fetch(`${httpHandle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, Authorization: "Bearer wrong-ephemeral-token-value" },
      body: listToolsBody,
    })
    expect(wrongAuthRes.status).toBe(401)

    const shortAuthRes = await fetch(`${httpHandle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, Authorization: "Bearer short" },
      body: listToolsBody,
    })
    expect(shortAuthRes.status).toBe(401)

    const authHeaders = { ...mcpHeaders, Authorization: `Bearer ${harnessA.mcpServer.getAuthToken()}` }

    // Valid Bearer token -> 200 with tools list.
    const validRes = await fetch(`${httpHandle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: listToolsBody,
    })
    expect(validRes.status).toBe(200)
    const toolsPayload = (await validRes.json()) as { result: { tools: Array<{ name: string }> } }
    expect(toolsPayload.result.tools.map(t => t.name)).toContain("propose_section_edit")

    // Switch active workspace to Workspace B, then verify fencing against stale Workspace A header and missing header.
    const workspaceARealRoot = await fs.realpath(harnessA.workspaceDir)
    const workspaceBRealRoot = await fs.realpath(harnessB.workspaceDir)
    await harnessA.workspaceService.openWorkspace(harnessB.workspaceDir)

    const staleToolRes = await fetch(`${httpHandle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: { ...authHeaders, [LORELOOM_MCP_WORKSPACE_HEADER]: workspaceARealRoot },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "update_blueprint",
          arguments: { articlePath: "posts/launch.md", thesis: "Poisoned from A", operations: [] },
        },
      }),
    })
    const stalePayload = (await staleToolRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    expect(stalePayload.result).toMatchObject({ isError: true })
    expect(stalePayload.result?.content?.[0]?.text).toMatch(/workspace mismatch/i)

    const missingWsRes = await fetch(`${httpHandle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "get_blueprint", arguments: { articlePath: "posts/launch.md" } },
      }),
    })
    const missingWsPayload = (await missingWsRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    expect(missingWsPayload.result).toMatchObject({ isError: true })
    expect(missingWsPayload.result?.content?.[0]?.text).toMatch(/X-Loreloom-Workspace/i)

    const workspaceBSidecar = await harnessA.articleStore.getSidecar("posts/launch.md")
    expect(workspaceBSidecar.sidecar.thesis).toBe("")
    expect(workspaceBSidecar.persisted).toBe(false)

    // Matching Workspace B header succeeds, including LF selection against Workspace B's CRLF file.
    const validCrlfRes = await fetch(`${httpHandle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: { ...authHeaders, [LORELOOM_MCP_WORKSPACE_HEADER]: workspaceBRealRoot },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "propose_selection_edit",
          arguments: {
            articlePath: "posts/launch.md",
            originalText: "## Why Local First\n\nWorkspace B content stays isolated.",
            replacementText: "## Why Local First\n\nWorkspace B content stays strictly fenced.",
            rationale: "Verify CRLF selection matching under valid workspace fence.",
          },
        },
      }),
    })
    const validCrlfPayload = (await validCrlfRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    expect(validCrlfPayload.result?.isError).toBeUndefined()
    const parsedProposal = JSON.parse(validCrlfPayload.result?.content?.[0]?.text ?? "{}") as {
      matchCount?: number
      status?: string
    }
    expect(parsedProposal).toMatchObject({ matchCount: 1, status: "pending" })
  })

  it("omits Blueprint MCP tools in plain-folder mode, allows in-memory propose_selection_edit, and restores all 8 tools after initialization", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-mcp-plain-",
      initializeWorkspace: false,
      files: {
        "draft.md": "# Plain Note\n\nSome rough prose to improve.\n",
      },
    })
    cleanups.add(harness.cleanup)

    const plainMcp = await connectInMemoryMcpClient(harness.mcpServer, { clientName: "vitest-mcp-plain" })
    cleanups.add(plainMcp.close)
    const plainTools = await plainMcp.client.listTools()
    const plainToolNames = plainTools.tools.map(tool => tool.name)
    expect(plainToolNames).toEqual(
      expect.arrayContaining(["propose_selection_edit", "read_skill", "search_help", "read_help"])
    )
    expect(plainToolNames).not.toContain("get_blueprint")
    expect(plainToolNames).not.toContain("update_blueprint")
    expect(plainToolNames).not.toContain("get_section")
    expect(plainToolNames).not.toContain("propose_section_edit")

    const proposeRes = await plainMcp.client.callTool({
      name: "propose_selection_edit",
      arguments: {
        articlePath: "draft.md",
        originalText: "Some rough prose to improve.",
        replacementText: "Clear, direct prose.",
        rationale: "Tighten phrasing",
      },
    })
    expect(proposeRes.isError).toBeUndefined()
    await expect(fs.access(path.join(harness.workspaceDir, ".loreloom"))).rejects.toMatchObject({ code: "ENOENT" })

    await harness.workspaceService.initializeWorkspace()
    const wsMcp = await connectInMemoryMcpClient(harness.mcpServer, { clientName: "vitest-mcp-initialized" })
    cleanups.add(wsMcp.close)
    const wsTools = await wsMcp.client.listTools()
    expect(wsTools.tools.map(tool => tool.name)).toHaveLength(8)
  })
})
