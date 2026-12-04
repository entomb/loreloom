import { describe, expect, it, vi } from "vitest"
import type { SseAgentDeltaPayload, SseConnectedPayload, WorkspaceFileResponse } from "@shared/api-contracts"
import { FileConflictApiError, LoreloomApiClient } from "@/lib/api"
import { FakeEventSource } from "@/test-utils/fake-transport"

interface CapturedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
}

function createRecordingFetch(responder: (req: CapturedRequest) => Response | Promise<Response>) {
  const calls: CapturedRequest[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? "GET").toUpperCase()
    const headers: Record<string, string> = {}
    if (init?.headers) {
      const normalized = new Headers(init.headers)
      normalized.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
    }
    const body = typeof init?.body === "string" ? init.body : undefined
    const req: CapturedRequest = { url, method, headers, body }
    calls.push(req)
    return responder(req)
  }
  return { fetchImpl, calls }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, { status })
}

describe("LoreloomApiClient HTTP and SSE transport", () => {
  it("sends X-Loreloom-Client: 1 on GET, PUT, POST, and DELETE requests", async () => {
    const { fetchImpl, calls } = createRecordingFetch(() => jsonResponse({ ok: true }))
    const client = new LoreloomApiClient({ baseUrl: "http://127.0.0.1:4310/", fetchImpl })

    await client.getHealth()
    await client.writeFile("posts/launch.md", "# Launch", { expectedHash: "abc", saveSource: "manual" })
    await client.createFile("posts/new.md", "# New")
    await client.deleteEntry("posts/old.md")

    expect(calls).toHaveLength(4)
    expect(calls.map(call => call.method)).toEqual(["GET", "PUT", "POST", "DELETE"])
    for (const call of calls) {
      expect(call.headers["x-loreloom-client"]).toBe("1")
      expect(call.headers.accept).toBe("application/json")
      expect(call.url).toMatch(/^http:\/\/127\.0\.0\.1:4310\/api\//)
    }
    expect(calls[0]?.headers["content-type"]).toBeUndefined()
    expect(calls[1]?.headers["content-type"]).toBe("application/json")
    expect(calls[2]?.headers["content-type"]).toBe("application/json")
    expect(calls[3]?.headers["content-type"]).toBeUndefined()
  })

  it("throws FileConflictApiError on 409 FILE_CONFLICT and handles JSON, non-JSON, and 204 responses", async () => {
    const latestFile: WorkspaceFileResponse = {
      path: "posts/launch.md",
      content: "# External disk edit",
      mtimeMs: 1700000000000,
      hash: "sha256-latest",
    }

    const { fetchImpl: conflictFetch } = createRecordingFetch(() =>
      jsonResponse({ error: "File changed on disk", code: "FILE_CONFLICT", latestFile }, 409)
    )
    const conflictClient = new LoreloomApiClient({ fetchImpl: conflictFetch })

    await expect(conflictClient.writeFile("posts/launch.md", "# Stale")).rejects.toMatchObject({
      name: "FileConflictApiError",
      message: "File changed on disk",
      latestFile,
    })
    await expect(conflictClient.writeFile("posts/launch.md", "# Stale")).rejects.toBeInstanceOf(FileConflictApiError)

    const { fetchImpl: jsonErrorFetch } = createRecordingFetch(() => jsonResponse({ error: "Invalid path" }, 400))
    const jsonErrorClient = new LoreloomApiClient({ fetchImpl: jsonErrorFetch })
    await expect(jsonErrorClient.readFile("../secret.md")).rejects.toThrow("Invalid path")

    const { fetchImpl: textErrorFetch } = createRecordingFetch(
      () => new Response("<html>Bad Gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } })
    )
    const textErrorClient = new LoreloomApiClient({ fetchImpl: textErrorFetch })
    await expect(textErrorClient.getHealth()).rejects.toThrow("Request failed (502)")

    const { fetchImpl: noContentFetch } = createRecordingFetch(() => new Response(null, { status: 204 }))
    const noContentClient = new LoreloomApiClient({ fetchImpl: noContentFetch })
    await expect(noContentClient.deleteEntry("posts/empty.md")).resolves.toBeUndefined()
  })

  it("encodes query params, path params, colon-delimited skill IDs, and POST /api/updates/check payloads", async () => {
    const { fetchImpl, calls } = createRecordingFetch(() => jsonResponse({}))
    const client = new LoreloomApiClient({ fetchImpl })

    await client.checkForUpdates({
      force: true,
      includePrereleases: true,
      platform: " linux ",
      arch: " x64 ",
    })
    await client.searchWorkspace("foo & bar?", { caseSensitive: true, maxResults: 25 })
    await client.listHistory("posts/my draft #1.md", 15)
    await client.getHistoryDiff({ path: "posts/a b.md", sha: "deadbeef", against: "current" })
    await client.listProposals("posts/a b.md", "pending")
    await client.removeSkill("loreloom:anti-ai")
    await client.readSkillContent("loreloom:anti-ai")

    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "/api/updates/check",
      body: JSON.stringify({
        force: true,
        includePrereleases: true,
        platform: "linux",
        arch: "x64",
      }),
    })
    expect(calls[0]?.headers["x-loreloom-client"]).toBe("1")

    expect(calls[1]?.url).toBe("/api/workspace/search?q=foo+%26+bar%3F&caseSensitive=true&maxResults=25")
    expect(calls[2]?.url).toBe("/api/history?path=posts%2Fmy+draft+%231.md&limit=15")
    expect(calls[3]?.url).toBe("/api/history/diff?path=posts%2Fa+b.md&sha=deadbeef&against=current")
    expect(calls[4]?.url).toBe("/api/proposals?path=posts%2Fa+b.md&status=pending")
    expect(calls[5]).toMatchObject({
      method: "DELETE",
      url: "/api/skills/loreloom%3Aanti-ai",
    })
    expect(calls[6]).toMatchObject({
      method: "GET",
      url: "/api/skills/loreloom%3Aanti-ai/content",
    })
  })

  it("delivers typed SSE payloads, survives malformed JSON, and detaches listeners plus closes on unsubscribe", () => {
    const warnings: unknown[][] = []
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      warnings.push(args)
    })
    const openedSources: FakeEventSource[] = []
    const client = new LoreloomApiClient({
      baseUrl: "http://127.0.0.1:4310",
      createEventSource: url => {
        const source = new FakeEventSource(url)
        openedSources.push(source)
        return source
      },
    })

    const receivedConnected: SseConnectedPayload[] = []
    const receivedDeltas: SseAgentDeltaPayload[] = []
    const receivedErrors: Event[] = []

    const unsubscribe = client.subscribeEvents({
      onConnected: payload => receivedConnected.push(payload),
      onAgentDelta: payload => receivedDeltas.push(payload),
      onError: error => receivedErrors.push(error),
    })

    expect(openedSources).toHaveLength(1)
    const source = openedSources[0]!
    expect(source.url).toBe("http://127.0.0.1:4310/api/events")
    expect(source.getListenerCount()).toBeGreaterThan(0)

    source.emit("connected", { clientId: "c-1", connectedAt: "2026-01-01T00:00:00.000Z" })
    source.emitRaw("agent:delta", "{not-valid-json")
    source.emit("agent:delta", {
      path: "posts/launch.md",
      sessionId: "sess-1",
      messageId: "msg-1",
      delta: "Hello",
      text: "Hello",
      timestamp: "2026-01-01T00:00:01.000Z",
    })
    source.emitError()

    expect(receivedConnected).toEqual([{ clientId: "c-1", connectedAt: "2026-01-01T00:00:00.000Z" }])
    expect(receivedDeltas).toHaveLength(1)
    expect(receivedDeltas[0]?.delta).toBe("Hello")
    expect(receivedErrors).toHaveLength(1)
    expect(warnings).toHaveLength(1)

    unsubscribe()
    expect(source).toMatchObject({ closed: true })
    expect(source.getListenerCount()).toBe(0)

    // Subsequent emissions after unsubscribe must not reach handlers.
    source.emit("connected", { clientId: "c-2", connectedAt: "2026-01-01T00:00:02.000Z" })
    expect(receivedConnected).toHaveLength(1)

    warnSpy.mockRestore()
  })
})
