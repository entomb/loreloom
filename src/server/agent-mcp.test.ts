import fs from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { Event, Provider } from "@opencode-ai/sdk"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AgentChatResponse, AgentStatusResponse, SseEventMap, SseEventName } from "../shared/api-contracts.js"
import type { OpencodeClientLike, OpencodeRuntimeFactory } from "./agent-service.js"
import { AgentService, selectDefaultModel } from "./agent-service.js"
import { ArticleStore } from "./article-store.js"
import { createApp } from "./index.js"
import { LoreloomMcpServer } from "./loreloom-mcp-server.js"
import { ProposalStore } from "./proposal-store.js"
import { SseHub } from "./sse-hub.js"
import { WorkspaceService } from "./workspace-service.js"

type RecordedEvent = {
  [K in SseEventName]: {
    event: K
    data: SseEventMap[K]
  }
}[SseEventName]

class MockEventQueue<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(item: T): void {
    if (this.closed) {
      return
    }
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined, done: true })
    }
  }

  async *stream(signal?: AbortSignal): AsyncGenerator<T, void, unknown> {
    if (signal) {
      signal.addEventListener("abort", () => this.close(), { once: true })
    }
    while (true) {
      if (this.items.length > 0) {
        const next = this.items.shift()
        if (next !== undefined) {
          yield next
        }
        continue
      }
      if (this.closed || signal?.aborted) {
        return
      }
      const next = await new Promise<IteratorResult<T>>(resolve => {
        this.waiters.push(resolve)
      })
      if (next.done) {
        return
      }
      yield next.value
    }
  }
}

interface WorkspaceFixture {
  rootDir: string
  sseHub: SseHub
  events: RecordedEvent[]
  workspaceService: WorkspaceService
  articleStore: ArticleStore
  proposalStore: ProposalStore
  mcpServer: LoreloomMcpServer
  cleanup: () => Promise<void>
}

async function createWorkspaceFixture(): Promise<WorkspaceFixture> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-agent-test-"))
  const workspaceDir = path.join(tempRoot, "workspace")
  const recentsPath = path.join(tempRoot, "recents.json")
  await fs.mkdir(path.join(workspaceDir, "context"), { recursive: true })
  await fs.mkdir(path.join(workspaceDir, "posts"), { recursive: true })

  await fs.writeFile(
    path.join(workspaceDir, "context", "voice.md"),
    "# Brand Voice\n\nWrite directly with concrete examples.\n",
    "utf8"
  )
  await fs.writeFile(
    path.join(workspaceDir, "context", "product.md"),
    "# Loreloom Product\n\nLocal-first Markdown writing studio with Blueprint trees.\n",
    "utf8"
  )
  await fs.writeFile(
    path.join(workspaceDir, "posts", "launch.md"),
    [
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
    ].join("\n"),
    "utf8"
  )

  const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
  const events: RecordedEvent[] = []
  const originalBroadcast = sseHub.broadcast.bind(sseHub)
  sseHub.broadcast = (<K extends SseEventName>(event: K, data: SseEventMap[K]) => {
    events.push({ event, data } as RecordedEvent)
    originalBroadcast(event, data)
  }) as SseHub["broadcast"]

  const workspaceService = new WorkspaceService({ sseHub, recentsPath })
  await workspaceService.openWorkspace(workspaceDir)

  const articleStore = new ArticleStore({ workspaceService, sseHub })
  const proposalStore = new ProposalStore({ workspaceService, sseHub })
  const mcpServer = new LoreloomMcpServer({
    workspaceService,
    articleStore,
    proposalStore,
    sseHub,
    authToken: "test-ephemeral-mcp-token",
  })

  return {
    rootDir: workspaceDir,
    sseHub,
    events,
    workspaceService,
    articleStore,
    proposalStore,
    mcpServer,
    cleanup: async () => {
      await mcpServer.close()
      articleStore.dispose()
      await workspaceService.close()
      sseHub.closeAll()
      await fs.rm(tempRoot, { recursive: true, force: true })
    },
  }
}

function createMockProviders(): Provider[] {
  const baseCapabilities = {
    temperature: true,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
  }
  return [
    {
      id: "openai",
      name: "OpenAI",
      source: "api",
      env: ["OPENAI_API_KEY"],
      options: {},
      models: {
        "gpt-6-luna": {
          id: "gpt-6-luna",
          providerID: "openai",
          api: { id: "gpt-6-luna", url: "https://api.openai.com", npm: "@ai-sdk/openai" },
          name: "GPT-6 Luna",
          capabilities: baseCapabilities,
          cost: { input: 5, output: 15, cache: { read: 1, write: 1 } },
          limit: { context: 128000, output: 8192 },
          status: "active",
          options: {},
          headers: {},
        },
      },
    },
    {
      id: "opencode-go",
      name: "OpenCode Go",
      source: "api",
      env: [],
      options: {},
      models: {
        "glm-5.3-flash": {
          id: "glm-5.3-flash",
          providerID: "opencode-go",
          api: { id: "glm-5.3-flash", url: "https://opencode.ai", npm: "@ai-sdk/openai-compatible" },
          name: "GLM 5.3 Flash",
          capabilities: baseCapabilities,
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 128000, output: 8192 },
          status: "active",
          options: {},
          headers: {},
        },
        "deepseek-v4.1-flash": {
          id: "deepseek-v4.1-flash",
          providerID: "opencode-go",
          api: { id: "deepseek-v4.1-flash", url: "https://opencode.ai", npm: "@ai-sdk/openai-compatible" },
          name: "DeepSeek v4.1 Flash",
          capabilities: baseCapabilities,
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 128000, output: 8192 },
          status: "active",
          options: {},
          headers: {},
        },
      },
    },
  ]
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition")
    }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

describe("ProposalStore persistence and SSE broadcasts", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("creates, persists, hydrates, and updates proposals while broadcasting SSE events", async () => {
    const fixture = await createWorkspaceFixture()
    cleanups.push(fixture.cleanup)

    const sidecar = await fixture.articleStore.ensureSidecar("posts/launch.md")
    const created = await fixture.proposalStore.createProposal({
      articleId: sidecar.sidecar.articleId,
      filePath: "posts/launch.md",
      kind: "section",
      nodeId: sidecar.sidecar.nodes[0]?.id ?? null,
      originalText: "## Why Local First\n\nWriters deserve plain Markdown files that work in every editor.",
      proposedText: "## Why Local First\n\nPlain Markdown files keep writers in permanent control of their work.",
      rationale: "Sharpen the opening claim.",
    })

    expect(created.id).toMatch(/^prop_/)
    expect(created.status).toBe("pending")
    expect(fixture.proposalStore.getProposal(created.id)?.rationale).toBe("Sharpen the opening claim.")

    const listedById = await fixture.proposalStore.listProposals(sidecar.sidecar.articleId)
    expect(listedById).toHaveLength(1)
    const listedByPath = await fixture.proposalStore.listProposals("posts/launch.md")
    expect(listedByPath).toHaveLength(1)

    const persistedRaw = await fs.readFile(
      path.join(fixture.rootDir, ".loreloom", "proposals", `${sidecar.sidecar.articleId}.json`),
      "utf8"
    )
    expect(persistedRaw).toContain(created.id)

    const updated = await fixture.proposalStore.updateStatus(created.id, "accepted")
    expect(updated.status).toBe("accepted")

    // Verify a fresh ProposalStore hydrates persisted proposals from disk.
    const reloadedStore = new ProposalStore({ workspaceService: fixture.workspaceService })
    const hydrated = await reloadedStore.listProposals(sidecar.sidecar.articleId)
    expect(hydrated).toHaveLength(1)
    expect(hydrated[0]?.status).toBe("accepted")

    const eventNames = fixture.events.map(item => item.event)
    expect(eventNames).toContain("proposal:created")
    expect(eventNames).toContain("proposal:updated")
  })
})

describe("LoreloomMcpServer tools and Streamable HTTP auth", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("exposes all 5 MCP tools and never silently overwrites Markdown files on propose", async () => {
    const fixture = await createWorkspaceFixture()
    cleanups.push(fixture.cleanup)

    await fixture.articleStore.updateContext("posts/launch.md", ["context"], "Explain why local-first writing wins.")
    const originalDiskMarkdown = await fs.readFile(path.join(fixture.rootDir, "posts", "launch.md"), "utf8")

    const mcp = fixture.mcpServer.createMcpServer()
    const client = new Client({ name: "vitest-mcp-client", version: "0.1.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await mcp.connect(serverTransport)
    await client.connect(clientTransport)
    cleanups.push(async () => {
      await client.close()
      await mcp.close()
    })

    const toolList = await client.listTools()
    const toolNames = toolList.tools.map(t => t.name).toSorted()
    expect(toolNames).toEqual([
      "get_blueprint",
      "get_section",
      "propose_section_edit",
      "propose_selection_edit",
      "update_blueprint",
    ])

    // 1. get_blueprint
    const bpRes = await client.callTool({
      name: "get_blueprint",
      arguments: { articlePath: "posts/launch.md" },
    })
    expect(Boolean(bpRes.isError)).toBe(false)
    const bpJson = JSON.parse((bpRes.content as Array<{ text: string }>)[0]!.text) as {
      thesis: string
      resolvedContextFiles: string[]
      nodes: Array<{ id: string; title: string; parentId: string | null }>
    }
    expect(bpJson.thesis).toBe("Explain why local-first writing wins.")
    expect(bpJson.resolvedContextFiles).toEqual(["context/product.md", "context/voice.md"])
    expect(bpJson.nodes.map(n => n.title)).toEqual(["Why Local First", "Zero Frontmatter Lock-in", "Next Steps"])

    const firstNodeId = bpJson.nodes[0]!.id
    const secondNodeId = bpJson.nodes[1]!.id

    // 2. get_section
    const secRes = await client.callTool({
      name: "get_section",
      arguments: { articlePath: "posts/launch.md", nodeId: secondNodeId },
    })
    expect(Boolean(secRes.isError)).toBe(false)
    const secJson = JSON.parse((secRes.content as Array<{ text: string }>)[0]!.text) as {
      title: string
      parent: { id: string; title: string } | null
      markdown: string
    }
    expect(secJson.title).toBe("Zero Frontmatter Lock-in")
    expect(secJson.parent?.id).toBe(firstNodeId)
    expect(secJson.markdown).toContain("All studio metadata lives inside .loreloom/")

    // 3. update_blueprint (add, update, move, remove + SSE article:updated)
    fixture.events.length = 0
    const updRes = await client.callTool({
      name: "update_blueprint",
      arguments: {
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
      },
    })
    expect(Boolean(updRes.isError)).toBe(false)
    const updJson = JSON.parse((updRes.content as Array<{ text: string }>)[0]!.text) as {
      thesis: string
      nodes: Array<{ id: string; title: string; prompt: string }>
    }
    expect(updJson.thesis).toBe("Updated thesis via MCP")
    expect(updJson.nodes[0]?.id).toBe("sec_custom_faq")
    expect(updJson.nodes.find(n => n.id === firstNodeId)?.prompt).toBe("Emphasize long-term portability and speed.")
    expect(fixture.events.map(item => item.event)).toContain("article:updated")

    // Reject cyclic move cleanly
    const cycleRes = await client.callTool({
      name: "update_blueprint",
      arguments: {
        articlePath: "posts/launch.md",
        operations: [{ op: "move", nodeId: firstNodeId, parentId: secondNodeId }],
      },
    })
    expect(cycleRes).toMatchObject({ isError: true })

    // 4. propose_section_edit
    fixture.events.length = 0
    const propSecRes = await client.callTool({
      name: "propose_section_edit",
      arguments: {
        articlePath: "posts/launch.md",
        nodeId: firstNodeId,
        markdown: "## Why Local First\n\nYour writing belongs in plain Markdown files on your disk, forever.",
        rationale: "Make the opening punchier and clearer.",
      },
    })
    expect(Boolean(propSecRes.isError)).toBe(false)
    const propSecJson = JSON.parse((propSecRes.content as Array<{ text: string }>)[0]!.text) as {
      proposalId: string
      status: string
      kind: string
    }
    expect(propSecJson.status).toBe("pending")
    expect(propSecJson.kind).toBe("section")
    expect(fixture.proposalStore.getProposal(propSecJson.proposalId)?.proposedText).toContain(
      "plain Markdown files on your disk, forever."
    )
    expect(fixture.events.map(item => item.event)).toContain("proposal:created")

    // 5. propose_selection_edit (rejects non-matching text, creates proposal for matching passage)
    const badSelRes = await client.callTool({
      name: "propose_selection_edit",
      arguments: {
        articlePath: "posts/launch.md",
        originalText: "This text definitely does not exist in launch.md",
        replacementText: "Replacement",
        rationale: "Should fail validation.",
      },
    })
    expect(badSelRes).toMatchObject({ isError: true })

    const goodSelRes = await client.callTool({
      name: "propose_selection_edit",
      arguments: {
        articlePath: "posts/launch.md",
        originalText: "All studio metadata lives inside .loreloom/ so files stay portable.",
        replacementText: "Studio metadata stays isolated inside `.loreloom/`, keeping every Markdown file portable.",
        rationale: "Highlight .loreloom/ with inline code formatting.",
      },
    })
    expect(Boolean(goodSelRes.isError)).toBe(false)
    const goodSelJson = JSON.parse((goodSelRes.content as Array<{ text: string }>)[0]!.text) as {
      proposalId: string
      matchCount: number
    }
    expect(goodSelJson.matchCount).toBe(1)
    expect(fixture.proposalStore.getProposal(goodSelJson.proposalId)?.kind).toBe("selection")

    // Verify disk file was NEVER modified by any proposal tool.
    const diskAfterPropose = await fs.readFile(path.join(fixture.rootDir, "posts", "launch.md"), "utf8")
    expect(diskAfterPropose).toBe(originalDiskMarkdown)
  })

  it("enforces ephemeral Bearer authentication on /api/mcp and serves Streamable HTTP JSON-RPC", async () => {
    const fixture = await createWorkspaceFixture()
    cleanups.push(fixture.cleanup)

    const instance = createApp({
      mode: "production",
      heartbeatIntervalMs: 0,
      sseHub: fixture.sseHub,
      workspaceService: fixture.workspaceService,
      articleStore: fixture.articleStore,
      proposalStore: fixture.proposalStore,
      mcpServer: fixture.mcpServer,
    })

    const server = http.createServer(instance.app)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    const { port } = server.address() as AddressInfo
    instance.setBoundPort(port)
    cleanups.push(async () => {
      await instance.agentService.close()
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    })

    const baseUrl = `http://127.0.0.1:${port}`
    const mcpHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    }

    // Missing auth header -> 401
    const noAuth = await fetch(`${baseUrl}/api/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    expect(noAuth.status).toBe(401)

    // Wrong token -> 401
    const wrongAuth = await fetch(`${baseUrl}/api/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, Authorization: "Bearer wrong-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    expect(wrongAuth.status).toBe(401)

    // Valid Bearer token -> 200 with tools list
    const validRes = await fetch(`${baseUrl}/api/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, Authorization: `Bearer ${fixture.mcpServer.getAuthToken()}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    })
    expect(validRes.status).toBe(200)
    const body = (await validRes.json()) as { result: { tools: Array<{ name: string }> } }
    expect(body.result.tools.map(t => t.name)).toContain("propose_section_edit")
  })
})

describe("AgentService session lifecycle, prompt assembly, and streaming", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("reports structured unavailable state when opencode binary is missing", async () => {
    const fixture = await createWorkspaceFixture()
    cleanups.push(fixture.cleanup)

    const agentService = new AgentService({
      workspaceService: fixture.workspaceService,
      articleStore: fixture.articleStore,
      proposalStore: fixture.proposalStore,
      sseHub: fixture.sseHub,
      getMcpEndpoint: () => ({ url: "http://127.0.0.1:3141/api/mcp", token: "tok" }),
      binaryResolver: async () => null,
      opencodeUrl: null,
    })
    cleanups.push(() => agentService.close())

    const status = await agentService.getStatus()
    expect(status.state).toBe("unavailable")
    expect(status.reason).toContain("opencode")
    expect(status.setupInstructions).toContain("opencode.ai/install")
    expect(status.models).toEqual([])
    expect(status.defaultModel).toBeNull()

    await expect(
      agentService.sendMessage({
        path: "posts/launch.md",
        message: "Draft the intro",
      })
    ).rejects.toThrow(/opencode/i)
  })

  it("persists session ID, assembles context/blueprint prompts, streams deltas/tools, enforces 1-turn guard, and cancels cleanly", async () => {
    const fixture = await createWorkspaceFixture()
    cleanups.push(fixture.cleanup)

    await fixture.articleStore.updateContext("posts/launch.md", ["context"], "Local-first writing wins.")
    const eventQueue = new MockEventQueue<Event>()
    const capturedPrompts: Array<{ sessionId: string; system?: string; text: string; model?: unknown }> = []
    const abortCalls: string[] = []
    let sessionCounter = 0

    const mockClient: OpencodeClientLike = {
      config: {
        providers: vi.fn<OpencodeClientLike["config"]["providers"]>(async () => ({
          data: {
            providers: createMockProviders(),
            default: { openai: "gpt-6-luna" },
          },
        })),
      },
      session: {
        create: vi.fn<OpencodeClientLike["session"]["create"]>(async () => ({
          data: { id: `ses_test_${++sessionCounter}` },
        })),
        messages: vi.fn<OpencodeClientLike["session"]["messages"]>(async () => ({
          data: [],
        })),
        promptAsync: vi.fn<NonNullable<OpencodeClientLike["session"]["promptAsync"]>>(async options => {
          capturedPrompts.push({
            sessionId: options.path.id,
            system: options.body?.system,
            text: options.body?.parts[0]?.text ?? "",
            model: options.body?.model,
          })
          return { data: undefined }
        }),
        abort: vi.fn<OpencodeClientLike["session"]["abort"]>(async options => {
          abortCalls.push(options.path.id)
          return { data: true }
        }),
      },
      event: {
        subscribe: vi.fn<OpencodeClientLike["event"]["subscribe"]>(async options => ({
          stream: eventQueue.stream(options?.signal),
        })),
      },
    }

    const factory: OpencodeRuntimeFactory = vi.fn<OpencodeRuntimeFactory>(async () => ({
      client: mockClient,
      serverUrl: "http://127.0.0.1:49999",
      close: () => {
        eventQueue.close()
      },
    }))

    const agentService = new AgentService({
      workspaceService: fixture.workspaceService,
      articleStore: fixture.articleStore,
      proposalStore: fixture.proposalStore,
      sseHub: fixture.sseHub,
      getMcpEndpoint: () => ({ url: "http://127.0.0.1:3141/api/mcp", token: "tok" }),
      binaryResolver: async () => "/usr/local/bin/opencode",
      opencodeUrl: null,
      opencodeFactory: factory,
    })
    cleanups.push(() => agentService.close())

    // Status lists models and prefers cheap/free flash model (`glm-5.3-flash`) over expensive default.
    const status: AgentStatusResponse = await agentService.getStatus()
    expect(status.state).toBe("ready")
    expect(status.models).toHaveLength(3)
    expect(status.defaultModel).toEqual({ providerID: "opencode-go", modelID: "glm-5.3-flash" })
    expect(selectDefaultModel(status.models)).toEqual({ providerID: "opencode-go", modelID: "glm-5.3-flash" })

    const articleBefore = await fixture.articleStore.getSidecar("posts/launch.md")
    const targetNode = articleBefore.sidecar.nodes[0]!

    // Start turn 1 targeting a specific Blueprint node
    const sendRes = await agentService.sendMessage({
      path: "posts/launch.md",
      message: "Tighten this section using our brand voice.",
      target: { kind: "node", nodeId: targetNode.id, title: targetNode.title },
    })

    expect(sendRes).toMatchObject({ sessionId: "ses_test_1", isBusy: true })

    // Verify opencodeSessionId was persisted to .loreloom/articles/<id>.json
    const persistedArticle = await fixture.articleStore.getSidecar("posts/launch.md")
    expect(persistedArticle.sidecar.opencodeSessionId).toBe("ses_test_1")

    // Verify prompt assembly waited & ran with context files, blueprint tree, target scope, and MCP guidance
    await waitForCondition(() => capturedPrompts.length === 1)
    expect(capturedPrompts[0]?.system).toContain("propose_section_edit")
    expect(capturedPrompts[0]?.text).toContain("context/voice.md")
    expect(capturedPrompts[0]?.text).toContain("context/product.md")
    expect(capturedPrompts[0]?.text).toContain(targetNode.id)
    expect(capturedPrompts[0]?.text).toContain("Tighten this section using our brand voice.")

    // One-active-turn-per-article guard must reject a concurrent turn with 409
    await expect(
      agentService.sendMessage({
        path: "posts/launch.md",
        message: "Second overlapping prompt",
      })
    ).rejects.toMatchObject({ statusCode: 409 })

    // Emit streaming events: text -> tool running -> tool completed -> second text part -> session idle
    eventQueue.push({
      type: "message.updated",
      properties: {
        info: {
          id: "oc_msg_1",
          sessionID: "ses_test_1",
          role: "assistant",
          time: { created: Date.now() },
          parentID: "oc_u_1",
          modelID: "glm-5.3-flash",
          providerID: "opencode-go",
          mode: "build",
          path: { cwd: fixture.rootDir, root: fixture.rootDir },
          cost: 0,
          tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    eventQueue.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_text_1",
          sessionID: "ses_test_1",
          messageID: "oc_msg_1",
          type: "text",
          text: "Checking voice guidelines.",
        },
        delta: "Checking voice guidelines.",
      },
    })
    eventQueue.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_tool_1",
          sessionID: "ses_test_1",
          messageID: "oc_msg_1",
          type: "tool",
          callID: "call_1",
          tool: "loreloom_propose_section_edit",
          state: {
            status: "running",
            input: { articlePath: "posts/launch.md", nodeId: targetNode.id },
            title: "Propose section edit",
            time: { start: Date.now() },
          },
        },
      },
    })
    eventQueue.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_tool_1",
          sessionID: "ses_test_1",
          messageID: "oc_msg_1",
          type: "tool",
          callID: "call_1",
          tool: "loreloom_propose_section_edit",
          state: {
            status: "completed",
            input: { articlePath: "posts/launch.md", nodeId: targetNode.id },
            output: '{"proposalId":"prop_123"}',
            title: "Propose section edit",
            metadata: {},
            time: { start: Date.now() - 50, end: Date.now() },
          },
        },
      },
    })
    eventQueue.push({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_text_2",
          sessionID: "ses_test_1",
          messageID: "oc_msg_1",
          type: "text",
          text: "I proposed a tighter opening section for review.",
        },
        delta: "I proposed a tighter opening section for review.",
      },
    })
    eventQueue.push({
      type: "session.idle",
      properties: { sessionID: "ses_test_1" },
    })

    await waitForCondition(() =>
      fixture.events.some(
        item => item.event === "agent:status" && item.data.path === "posts/launch.md" && !item.data.isBusy
      )
    )

    const chatAfterTurn1: AgentChatResponse = await agentService.getChatState("posts/launch.md")
    expect(chatAfterTurn1.isBusy).toBe(false)
    expect(chatAfterTurn1.sessionId).toBe("ses_test_1")
    expect(chatAfterTurn1.messages).toHaveLength(2)
    expect(chatAfterTurn1.messages[1]?.text).toBe(
      "Checking voice guidelines.\n\nI proposed a tighter opening section for review."
    )
    expect(chatAfterTurn1.messages[1]?.tools).toHaveLength(1)
    expect(chatAfterTurn1.messages[1]?.tools[0]?.status).toBe("completed")

    const emittedNames = fixture.events.map(item => item.event)
    expect(emittedNames).toContain("agent:delta")
    expect(emittedNames).toContain("agent:tool")
    expect(emittedNames).toContain("agent:message")

    // Turn 2 reuses persisted session ID and supports cancelTurn via session.abort
    const turn2 = await agentService.sendMessage({
      path: "posts/launch.md",
      message: "Expand the next section",
    })
    expect(turn2.sessionId).toBe("ses_test_1")

    const cancelRes = await agentService.cancelTurn("posts/launch.md")
    expect(cancelRes).toEqual({ path: "posts/launch.md", cancelled: true })
    expect(abortCalls).toEqual(["ses_test_1"])

    const chatAfterCancel = await agentService.getChatState("posts/launch.md")
    expect(chatAfterCancel.isBusy).toBe(false)
    expect(chatAfterCancel.messages[chatAfterCancel.messages.length - 1]?.status).toBe("cancelled")
  })
})
