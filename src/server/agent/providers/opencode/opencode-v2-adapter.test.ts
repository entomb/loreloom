import fs from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AgentRuntimeEvent } from "../../agent-runtime.js"
import { OpencodeV2Adapter, STATIC_DENIED_ACTIONS, extractV2TokenUsage } from "./opencode-v2-adapter.js"
import { createFakeOpencodeV2Server } from "../../../test-utils/opencode-v2-harness.js"
import { createCleanupStack, createTempWorkspaceHarness } from "../../../test-utils/server-harness.js"

describe("OpencodeV2Adapter HTTP, MCP registration, permission allowlist, SSE, and pagination", () => {
  const cleanups = createCleanupStack()

  afterEach(async () => {
    await cleanups.run()
  })

  it("rejects non-loopback baseUrl values immediately in constructor", () => {
    for (const badUrl of [
      "https://evil.example",
      "http://192.168.1.50:4096",
      "http://user:pass@127.0.0.1:4096",
      "ftp://127.0.0.1:4096",
      "not-a-url",
    ]) {
      expect(
        () =>
          new OpencodeV2Adapter({
            baseUrl: badUrl,
            mcpEndpoint: { url: "http://127.0.0.1:3141/api/mcp", token: "secret-mcp-token" },
          })
      ).toThrow(/non-loopback/i)
    }
  })

  it("polls past empty startup model catalogs, deduplicates concurrent MCP registrations, and writes no .opencode files", async () => {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-v2-poll-" })
    cleanups.add(harness.cleanup)

    const fakeServer = await createFakeOpencodeV2Server({
      password: "test-v2-pass",
      emptyModelPollCount: 1,
      mcpRegistrationDelayMs: 15,
    })
    cleanups.add(fakeServer.close)

    const adapter = new OpencodeV2Adapter({
      baseUrl: fakeServer.baseUrl,
      password: "test-v2-pass",
      mcpEndpoint: { url: "http://127.0.0.1:4999/api/mcp", token: "ephemeral-mcp-token" },
      modelPollAttempts: 3,
      modelPollIntervalMs: 5,
    })

    // Fire two concurrent calls for the same workspace directory to prove ensureMcpRegistered deduplicates in-flight PUTs.
    const [firstResult, secondResult] = await Promise.all([
      adapter.listProvidersAndModels(harness.workspaceDir),
      adapter.createSession({ title: "Concurrent Session", directory: harness.workspaceDir }),
    ])

    expect(fakeServer.getModelListAttempts()).toBe(2)
    expect(firstResult.providers.map(p => p.id)).toEqual(["opencode", "opencode-go"])
    expect(firstResult.models).toHaveLength(2)
    expect(firstResult.defaults).toEqual({ "opencode-go": "glm-5.3-flash" })
    expect(secondResult.sessionId).toBe("ses_v2_1")
    expect({ mcpRegistered: adapter.isMcpRegistered() }).toEqual({ mcpRegistered: true })

    // Only a single MCP registration PUT should have been issued for this canonical workspace directory.
    expect(fakeServer.mcpRegistrations).toHaveLength(1)
    const canonicalWorkspace = await fs.realpath(harness.workspaceDir)
    expect(fakeServer.mcpRegistrations[0]).toMatchObject({
      location: harness.workspaceDir,
      body: {
        config: {
          type: "remote",
          url: "http://127.0.0.1:4999/api/mcp",
          oauth: false,
          disabled: false,
          codemode: false,
          headers: {
            Authorization: "Bearer ephemeral-mcp-token",
            "X-Loreloom-Workspace": canonicalWorkspace,
          },
        },
      },
    })

    const workspaceEntries = await fs.readdir(harness.workspaceDir)
    expect(workspaceEntries).not.toContain(".opencode")
  })

  it("enforces static session deny list and default-deny session-scoped permission.asked allowlist", async () => {
    const fakeServer = await createFakeOpencodeV2Server()
    cleanups.add(fakeServer.close)

    const adapter = new OpencodeV2Adapter({ baseUrl: fakeServer.baseUrl })
    const { sessionId } = await adapter.createSession({ title: "Hardened Session", directory: "/tmp/ws" })

    expect(fakeServer.createdSessions).toHaveLength(1)
    expect(fakeServer.createdSessions[0]?.body).toMatchObject({
      permissions: STATIC_DENIED_ACTIONS.map(action => ({ action, resource: "*", effect: "deny" })),
    })

    const abortController = new AbortController()
    const streamTask = (async () => {
      for await (const event of adapter.subscribeEvents(abortController.signal)) {
        // Consume stream while permission.asked events trigger replyToPermission.
        void event
      }
    })()
    cleanups.add(async () => {
      abortController.abort()
      fakeServer.endSse()
      await streamTask.catch(() => undefined)
    })

    await fakeServer.waitForSseClient()

    const deniedActions = [...STATIC_DENIED_ACTIONS, "thirdparty_mcp", "unknown_custom_tool", "loreloom_unknown_tool"]
    for (const action of deniedActions) {
      fakeServer.emitSse({
        type: "permission.asked",
        data: { id: `perm_deny_${action}`, sessionID: sessionId, action, resources: ["posts/launch.md"] },
      })
    }

    // Foreign-session permission prompts must be ignored completely (zero replies).
    fakeServer.emitSse({
      type: "permission.asked",
      data: { id: "perm_foreign_mcp", sessionID: "ses_foreign_unrelated", action: "loreloom_propose_section_edit" },
    })
    fakeServer.emitSse({
      type: "permission.asked",
      data: { id: "perm_foreign_edit", sessionID: "ses_foreign_unrelated", action: "edit" },
    })

    // All 8 Loreloom MCP tools on the owned session are approved with `{ decision: "once" }`.
    const allowedActions = [
      "loreloom_get_blueprint",
      "loreloom_update_blueprint",
      "loreloom_get_section",
      "loreloom_propose_section_edit",
      "loreloom_propose_selection_edit",
      "loreloom_read_skill",
      "loreloom_search_help",
      "loreloom_read_help",
    ]
    for (const action of allowedActions) {
      fakeServer.emitSse({
        type: "permission.asked",
        data: { id: `perm_allow_${action}`, sessionID: sessionId, action },
      })
    }

    const expectedTotalReplies = deniedActions.length + allowedActions.length
    await vi.waitFor(() => {
      expect(fakeServer.permissionReplies).toHaveLength(expectedTotalReplies)
    })

    expect(fakeServer.permissionReplies.filter(item => item.sessionId === "ses_foreign_unrelated")).toEqual([])

    for (const action of deniedActions) {
      expect(fakeServer.permissionReplies.find(item => item.requestId === `perm_deny_${action}`)?.body).toMatchObject({
        decision: "reject",
      })
    }
    for (const action of allowedActions) {
      expect(fakeServer.permissionReplies.find(item => item.requestId === `perm_allow_${action}`)?.body).toEqual({
        decision: "once",
      })
    }

    // Native interactive `question` prompts on owned sessions are auto-rejected; foreign sessions are ignored.
    expect(STATIC_DENIED_ACTIONS).toContain("question")
    fakeServer.emitSse({
      type: "question.asked",
      data: { id: "q_owned_1", sessionID: sessionId, questions: [{ question: "Topic?" }] },
    })
    fakeServer.emitSse({
      type: "question.asked",
      data: { requestID: "q_foreign_1", sessionID: "ses_foreign_unrelated", questions: [{ question: "Other?" }] },
    })
    await vi.waitFor(() => {
      expect(fakeServer.questionRejections).toHaveLength(1)
    })
    expect(fakeServer.questionRejections).toEqual([{ sessionId, requestId: "q_owned_1" }])
  })

  it("translates tool progress/success/failure, execution errors/interrupts, and prunes toolCalls immediately", async () => {
    const fakeServer = await createFakeOpencodeV2Server()
    cleanups.add(fakeServer.close)

    const adapter = new OpencodeV2Adapter({ baseUrl: fakeServer.baseUrl })
    const abortController = new AbortController()
    const received: AgentRuntimeEvent[] = []
    const readerDone = (async () => {
      for await (const event of adapter.subscribeEvents(abortController.signal)) {
        received.push(event)
      }
    })()

    await fakeServer.waitForSseClient()

    fakeServer.emitSse({ type: "session.step.started", data: { sessionID: "ses_1", assistantMessageID: "msg_1" } })
    fakeServer.emitSse({
      type: "session.tool.input.started",
      data: { sessionID: "ses_1", assistantMessageID: "msg_1", id: "call_ok", name: "loreloom_get_blueprint" },
    })
    fakeServer.emitSse({
      type: "session.tool.called",
      data: { sessionID: "ses_1", assistantMessageID: "msg_1", id: "call_ok", input: { articlePath: "a.md" } },
    })
    fakeServer.emitSse({
      type: "session.tool.progress",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_1",
        id: "call_ok",
        metadata: { title: "Reading blueprint outline" },
      },
    })
    fakeServer.emitSse({
      type: "session.tool.success",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_1",
        id: "call_ok",
        content: [{ type: "text", text: '{"ok":true}' }],
      },
    })
    // Reusing completed callId must not inherit stale name/input since toolCalls was pruned on success.
    fakeServer.emitSse({
      type: "session.tool.failed",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_1",
        id: "call_ok",
        error: { message: "Late duplicate failure" },
      },
    })
    fakeServer.emitSse({
      type: "session.text.delta",
      data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "Hi" },
    })
    fakeServer.emitSse({
      type: "session.text.ended",
      data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, text: "Hi" },
    })
    fakeServer.emitSse({ type: "session.execution.interrupted", data: { sessionID: "ses_1" } })
    fakeServer.emitSse({
      type: "session.execution.failed",
      data: { sessionID: "ses_2", error: { message: "Provider 503" } },
    })
    fakeServer.endSse()

    await readerDone

    expect(received.map(e => e.type)).toEqual([
      "message.started",
      "tool.updated",
      "tool.updated",
      "tool.updated",
      "tool.updated",
      "tool.updated",
      "text.delta",
      "text.completed",
      "session.idle",
      "session.error",
    ])
    expect(received[3]).toMatchObject({
      type: "tool.updated",
      activity: { callId: "call_ok", status: "running", title: "Reading blueprint outline" },
    })
    expect(received[4]).toMatchObject({
      type: "tool.updated",
      activity: { callId: "call_ok", tool: "loreloom_get_blueprint", status: "completed" },
    })
    expect(received[5]).toMatchObject({
      type: "tool.updated",
      activity: { callId: "call_ok", tool: "tool", status: "error", error: "Late duplicate failure" },
    })
    expect(received[9]).toEqual({
      type: "session.error",
      sessionId: "ses_2",
      error: "Provider 503",
    })
  })

  it("handles CRLF SSE frames, split chunks, malformed JSON tolerance, and AbortSignal teardown cleanly", async () => {
    const fakeServer = await createFakeOpencodeV2Server()
    cleanups.add(fakeServer.close)

    const adapter = new OpencodeV2Adapter({ baseUrl: fakeServer.baseUrl })
    const abortController = new AbortController()
    const received: AgentRuntimeEvent[] = []
    const readerDone = (async () => {
      try {
        for await (const event of adapter.subscribeEvents(abortController.signal)) {
          received.push(event)
        }
      } catch {
        // AbortError from fetch/reader abort is expected on cancel.
      }
    })()

    await fakeServer.waitForSseClient()

    // Malformed JSON frame must be ignored without breaking subsequent frames.
    fakeServer.writeRawSse("data: {not-valid-json\r\n\r\n")

    // Split a single CRLF frame across two separate chunks.
    const splitPayload = JSON.stringify({
      type: "session.text.delta",
      data: { sessionID: "ses_crlf", assistantMessageID: "msg_1", ordinal: 0, delta: "Chunked CRLF" },
    })
    const midpoint = Math.floor(splitPayload.length / 2)
    fakeServer.writeRawSse(`event: message\r\ndata: ${splitPayload.slice(0, midpoint)}`)
    fakeServer.writeRawSse(`${splitPayload.slice(midpoint)}\r\n\r\n`)

    await vi.waitFor(() => {
      expect(received).toHaveLength(1)
    })
    expect(received[0]).toMatchObject({
      type: "text.delta",
      sessionId: "ses_crlf",
      delta: "Chunked CRLF",
      text: "Chunked CRLF",
    })

    abortController.abort()
    await readerDone
  })

  it("paginates listMessages across cursors, sends prompts/instructions/model switches, aborts, and propagates HTTP errors", async () => {
    const fakeServer = await createFakeOpencodeV2Server({
      password: "secret-pass",
      messagePagesBySession: {
        ses_v2_1: [
          {
            data: [{ id: "msg_u1", type: "user", text: "Page 1 user prompt", time: { created: 1_700_000_000_000 } }],
            nextCursor: "cursor_page_2",
          },
          {
            data: [
              {
                id: "msg_a1",
                type: "assistant",
                model: { id: "deepseek-v4.1-flash-free", providerID: "opencode" },
                content: [
                  {
                    type: "tool",
                    id: "call_1",
                    name: "loreloom_propose_section_edit",
                    state: {
                      status: "completed",
                      input: { articlePath: "posts/launch.md" },
                      content: [{ type: "text", text: '{"proposalId":"prop_1"}' }],
                      metadata: { title: "Propose section edit" },
                    },
                    time: { created: 1_700_000_001_000, ran: 1_700_000_001_100, completed: 1_700_000_001_500 },
                  },
                  { type: "text", text: "Page 2 assistant reply." },
                ],
                time: { created: 1_700_000_001_000, completed: 1_700_000_002_000 },
              },
            ],
            nextCursor: null,
          },
        ],
      },
    })
    cleanups.add(fakeServer.close)

    const adapter = new OpencodeV2Adapter({ baseUrl: fakeServer.baseUrl, password: "secret-pass" })
    const { sessionId } = await adapter.createSession({ title: "Paginated Session" })
    expect(sessionId).toBe("ses_v2_1")

    await adapter.sendPrompt({
      sessionId,
      system: "Use propose_section_edit for prose.",
      prompt: "Refine the intro.",
      model: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
    })
    expect(fakeServer.instructionPuts).toEqual([{ sessionId, value: "Use propose_section_edit for prose." }])
    expect(fakeServer.modelSwitches).toEqual([
      { sessionId, model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" } },
    ])
    expect(fakeServer.promptsSent).toEqual([{ sessionId, text: "Refine the intro." }])

    const hydrated = await adapter.listMessages(sessionId)
    expect(hydrated).toHaveLength(2)
    expect(hydrated[0]).toMatchObject({ id: "msg_u1", role: "user", text: "Page 1 user prompt" })
    expect(hydrated[1]).toMatchObject({
      id: "msg_a1",
      role: "assistant",
      text: "Page 2 assistant reply.",
    })
    expect(hydrated[1]?.tools).toHaveLength(1)

    const aborted = await adapter.abortSession(sessionId)
    expect({ aborted }).toEqual({ aborted: true })
    expect(fakeServer.interruptedSessions).toEqual([sessionId])

    // HTTP 401 propagation (wrong credentials).
    const unauthAdapter = new OpencodeV2Adapter({ baseUrl: fakeServer.baseUrl, password: "wrong-password" })
    await expect(unauthAdapter.listProvidersAndModels()).rejects.toThrow(/Authentication required/i)

    // HTTP 500 propagation.
    fakeServer.setRouteError("GET /api/provider", { status: 500, body: { message: "Backend crashed" } })
    await expect(adapter.listProvidersAndModels()).rejects.toThrow(/Backend crashed/i)
  })

  it("aborts requestJson calls with a clear timeout error when OpenCode stalls", async () => {
    const stalledServer = http.createServer((_req, _res) => {
      // Intentionally never respond so AbortSignal.timeout fires.
    })
    await new Promise<void>((resolve, reject) => {
      stalledServer.once("error", reject)
      stalledServer.listen(0, "127.0.0.1", () => {
        stalledServer.off("error", reject)
        resolve()
      })
    })
    const { port } = stalledServer.address() as AddressInfo
    cleanups.add(
      () =>
        new Promise<void>((resolve, reject) => {
          stalledServer.closeIdleConnections()
          stalledServer.closeAllConnections()
          stalledServer.close(err => (err ? reject(err) : resolve()))
        })
    )

    const adapter = new OpencodeV2Adapter({
      baseUrl: `http://127.0.0.1:${port}`,
      requestTimeoutMs: 60,
      modelPollAttempts: 1,
    })

    await expect(adapter.listProvidersAndModels()).rejects.toThrow(/timed out after 60ms/i)
  })

  it("extracts token usage from OpenCode v2 tokens/usage payloads and session.step.ended SSE events", async () => {
    expect(
      extractV2TokenUsage({ input: 12_000, output: 850, cache: { read: 4_000, write: 500 }, reasoning: 200 })
    ).toEqual({
      input: 12_000,
      output: 850,
      cacheRead: 4_000,
      cacheWrite: 500,
      reasoning: 200,
    })
    expect(extractV2TokenUsage(null)).toBeUndefined()

    const fakeServer = await createFakeOpencodeV2Server()
    cleanups.add(fakeServer.close)

    const adapter = new OpencodeV2Adapter({ baseUrl: fakeServer.baseUrl })
    const abortController = new AbortController()
    const received: AgentRuntimeEvent[] = []
    const readerDone = (async () => {
      for await (const event of adapter.subscribeEvents(abortController.signal)) {
        received.push(event)
      }
    })()

    await fakeServer.waitForSseClient()
    fakeServer.emitSse({
      type: "session.step.ended",
      data: {
        sessionID: "ses_usage",
        assistantMessageID: "msg_u",
        tokens: { input: 24_000, output: 1_100, cache: { read: 6_000 } },
      },
    })
    fakeServer.emitSse({ type: "session.idle", data: { sessionID: "ses_usage" } })
    fakeServer.endSse()
    await readerDone

    expect(received).toContainEqual({
      type: "message.usage",
      sessionId: "ses_usage",
      messageId: "msg_u",
      tokenUsage: { input: 24_000, output: 1_100, cacheRead: 6_000 },
    })
  })
})
