import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AgentModelOption } from "../shared/domain-types.js"
import type { AgentRuntime, AgentRuntimeEvent, RawRuntimeModel, RawRuntimeProvider } from "./agent-runtime.js"
import { AgentService } from "./agent-service.js"
import { ArticleStore } from "./article-store.js"
import {
  buildModelOptions,
  compareModelsNewestFirst,
  inferModelFamilyGroup,
  isFreeModel,
  ModelCatalogService,
  selectDefaultModel,
} from "./model-catalog-service.js"
import { ProposalStore } from "./proposal-store.js"
import { SettingsService } from "./settings-service.js"
import { SseHub } from "./sse-hub.js"
import { WorkspaceService } from "./workspace-service.js"

const SAMPLE_MODELS_DEV_PAYLOAD = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    models: {
      "claude-sonnet-4-5-20250929": {
        id: "claude-sonnet-4-5-20250929",
        name: "Claude Sonnet 4.5",
        family: "claude-sonnet",
        release_date: "2025-09-29",
        reasoning: true,
        tool_call: true,
        status: "active",
        cost: { input: 3, output: 15 },
        limit: { context: 200_000 },
      },
      "claude-3-sonnet-20240229": {
        id: "claude-3-sonnet-20240229",
        name: "Claude 3 Sonnet",
        family: "claude-sonnet",
        release_date: "2024-02-29",
        reasoning: false,
        tool_call: true,
        status: "deprecated",
        cost: { input: 3, output: 15 },
        limit: { context: 200_000 },
      },
    },
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    models: {
      "gpt-5": {
        id: "gpt-5",
        name: "GPT-5",
        family: "gpt",
        release_date: "2025-08-07",
        reasoning: true,
        tool_call: true,
        status: "active",
        cost: { input: 1.25, output: 10 },
        limit: { context: 400_000 },
      },
    },
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    models: {
      "deepseek-r1": {
        id: "deepseek-r1",
        name: "DeepSeek R1",
        family: "deepseek-reasoner",
        release_date: "2025-01-20",
        reasoning: true,
        tool_call: false,
        status: "active",
        cost: { input: 0.55, output: 2.19 },
        limit: { context: 128_000 },
      },
    },
  },
  google: {
    id: "google",
    name: "Google",
    models: {
      "gemini-2.5-pro": {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        family: "gemini",
        release_date: "2025-03-25",
        reasoning: true,
        tool_call: true,
        status: "beta",
        cost: { input: 1.25, output: 10 },
        limit: { context: 1_048_576 },
      },
    },
  },
}

describe("ModelCatalogService, inferModelFamilyGroup, and compareModelsNewestFirst", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("makes zero remote calls by default (allowRemoteFetch: false) while reading pre-populated disk cache", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-catalog-opt-in-"))
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }))
    const cachePath = path.join(tempDir, "models-dev-cache.json")

    let fetchCalls = 0
    const fetchSpy = vi.fn<typeof fetch>().mockImplementation(async () => {
      fetchCalls += 1
      return Response.json(SAMPLE_MODELS_DEV_PAYLOAD, { status: 200 })
    })

    // Cold launch without cache: neither default getCatalog() nor explicit allowRemoteFetch: false triggers fetch.
    const coldService = new ModelCatalogService({
      cachePath,
      fetchImpl: fetchSpy,
      now: () => 1_700_000_000_000,
    })
    const emptyDefault = await coldService.getCatalog()
    const emptyExplicit = await coldService.getCatalog({ allowRemoteFetch: false })
    expect(emptyDefault.size).toBe(0)
    expect(emptyExplicit.size).toBe(0)
    expect(fetchCalls).toBe(0)

    // Pre-populate disk cache (even with an expired timestamp) and verify allowRemoteFetch: false reads it offline.
    await fs.writeFile(cachePath, JSON.stringify(SAMPLE_MODELS_DEV_PAYLOAD), "utf8")
    const cachedService = new ModelCatalogService({
      cachePath,
      cacheTtlMs: 1_000,
      fetchImpl: fetchSpy,
      now: () => 9_999_999_999_999,
    })
    const diskOnlyCatalog = await cachedService.getCatalog({ allowRemoteFetch: false })
    expect(diskOnlyCatalog.lookup("openai", "gpt-5")?.releaseDate).toBe("2025-08-07")
    expect(fetchCalls).toBe(0)

    // Opting in via allowRemoteFetch: true fetches models.dev when stale.
    const remoteCatalog = await cachedService.getCatalog({ allowRemoteFetch: true })
    expect(remoteCatalog.lookup("anthropic", "claude-sonnet-4-5-20250929")?.releaseDate).toBe("2025-09-29")
    expect(fetchCalls).toBe(1)
  })

  it("parses models.dev payload when opted in and matches exact and aggregator-prefixed/suffixed model IDs", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-catalog-test-"))
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }))
    const cachePath = path.join(tempDir, "models-dev-cache.json")

    let fetchCalls = 0
    const fetchMock: typeof fetch = async () => {
      fetchCalls += 1
      return Response.json(SAMPLE_MODELS_DEV_PAYLOAD, { status: 200 })
    }
    const service = new ModelCatalogService({
      cachePath,
      fetchImpl: fetchMock,
      now: () => 1_700_000_000_000,
    })

    const catalog = await service.getCatalog({ allowRemoteFetch: true })
    expect(fetchCalls).toBe(1)
    expect(catalog.size).toBe(5)

    // 1. Exact `(providerID, modelID)` match.
    expect(catalog.lookup("anthropic", "claude-sonnet-4-5-20250929")).toEqual({
      releaseDate: "2025-09-29",
      rawFamily: "claude-sonnet",
      status: "active",
      reasoning: true,
      supportsTools: true,
      contextLimit: 200_000,
      inputCost: 3,
      outputCost: 15,
    })

    // 2. Aggregator prefix + `:free` suffix + dotted version normalization (`anthropic/claude-sonnet-4.5:free`).
    expect(catalog.lookup("openrouter", "anthropic/claude-sonnet-4.5:free")).toMatchObject({
      releaseDate: "2025-09-29",
      rawFamily: "claude-sonnet",
      reasoning: true,
    })

    // 3. Aggregator prefix + `@...` suffix (`openrouter/google/gemini-2.5-pro@latest`).
    expect(catalog.lookup("opencode", "google/gemini-2.5-pro@latest")).toMatchObject({
      releaseDate: "2025-03-25",
      rawFamily: "gemini",
      status: "beta",
    })

    // 4. DeepSeek `:free` suffix (`deepseek/deepseek-r1:free`).
    expect(catalog.lookup("openrouter", "deepseek/deepseek-r1:free")).toMatchObject({
      releaseDate: "2025-01-20",
      rawFamily: "deepseek-reasoner",
      supportsTools: false,
    })
  })

  it("writes atomic disk cache, honors 24h TTL, and falls back to stale cache or empty index when offline", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-catalog-cache-"))
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }))
    const cachePath = path.join(tempDir, "nested", "models-dev-cache.json")

    let currentMs = 1_000_000
    let shouldFailFetch = false
    let fetchCalls = 0
    const fetchMock: typeof fetch = async () => {
      fetchCalls += 1
      if (shouldFailFetch) {
        throw new Error("ENETUNREACH")
      }
      return Response.json(SAMPLE_MODELS_DEV_PAYLOAD, { status: 200 })
    }

    // Populate disk cache with first instance when opted in.
    const serviceA = new ModelCatalogService({
      cachePath,
      cacheTtlMs: 24 * 60 * 60 * 1000,
      fetchImpl: fetchMock,
      now: () => currentMs,
    })
    const firstCatalog = await serviceA.getCatalog({ allowRemoteFetch: true })
    expect(firstCatalog.lookup("openai", "gpt-5")?.releaseDate).toBe("2025-08-07")
    expect(fetchCalls).toBe(1)

    // Verify atomic write left no `.tmp` files behind.
    const filesInCacheDir = await fs.readdir(path.dirname(cachePath))
    expect(filesInCacheDir).toEqual(["models-dev-cache.json"])

    // Fresh instance within 24h TTL reads disk cache without hitting network.
    currentMs += 12 * 60 * 60 * 1000
    const serviceB = new ModelCatalogService({
      cachePath,
      cacheTtlMs: 24 * 60 * 60 * 1000,
      fetchImpl: fetchMock,
      now: () => currentMs,
    })
    const cachedCatalog = await serviceB.getCatalog({ allowRemoteFetch: true })
    expect(cachedCatalog.lookup("openai", "gpt-5")?.releaseDate).toBe("2025-08-07")
    expect(fetchCalls).toBe(1)

    // After TTL expires while offline, falls back silently to stale disk cache.
    currentMs += 25 * 60 * 60 * 1000
    shouldFailFetch = true
    const serviceC = new ModelCatalogService({
      cachePath,
      cacheTtlMs: 24 * 60 * 60 * 1000,
      fetchImpl: fetchMock,
      now: () => currentMs,
    })
    const staleCatalog = await serviceC.getCatalog({ allowRemoteFetch: true })
    expect(fetchCalls).toBe(2)
    expect(staleCatalog.lookup("openai", "gpt-5")?.releaseDate).toBe("2025-08-07")

    // With no disk cache and failing fetch, returns empty index without throwing.
    const emptyService = new ModelCatalogService({
      cachePath: path.join(tempDir, "missing-cache.json"),
      fetchImpl: (async () => Response.json({}, { status: 503 })) as unknown as typeof fetch,
      now: () => currentMs,
    })
    const emptyCatalog = await emptyService.getCatalog({ allowRemoteFetch: true })
    expect(emptyCatalog.size).toBe(0)
    expect(emptyCatalog.lookup("openai", "gpt-5")).toBeNull()
  })

  it("infers clean normalized family groups across aggregators and model variants", () => {
    expect(inferModelFamilyGroup({ modelID: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" })).toBe("Claude")
    expect(
      inferModelFamilyGroup({
        modelID: "claude-3-5-sonnet@20241022",
        name: "Claude 3.5 Sonnet",
        providerID: "google-vertex",
      })
    ).toBe("Claude")
    expect(inferModelFamilyGroup({ modelID: "openai/gpt-5.2", name: "GPT-5.2" })).toBe("GPT")
    expect(inferModelFamilyGroup({ modelID: "o3-mini", name: "o3-mini" })).toBe("GPT")
    expect(inferModelFamilyGroup({ modelID: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro" })).toBe("Gemini")
    expect(inferModelFamilyGroup({ modelID: "deepseek/deepseek-r1:free", name: "DeepSeek R1" })).toBe("DeepSeek")
    expect(inferModelFamilyGroup({ modelID: "qwen/qwen3-235b", name: "Qwen 3 235B" })).toBe("Qwen")
    expect(inferModelFamilyGroup({ modelID: "meta-llama/llama-3.3-70b", name: "Llama 3.3 70B" })).toBe("Llama")
    expect(inferModelFamilyGroup({ modelID: "x-ai/grok-3", name: "Grok 3" })).toBe("Grok")
    expect(inferModelFamilyGroup({ modelID: "mistralai/codestral-latest", name: "Codestral" })).toBe("Mistral")
    expect(
      inferModelFamilyGroup({
        modelID: "hy4-flash-free",
        name: "HY 4 Flash",
        rawFamily: "hy-flash-free",
        providerID: "opencode",
      })
    ).toBe("HY")
    expect(
      inferModelFamilyGroup({
        modelID: "hy3-free",
        name: "HY 3",
        rawFamily: "hy-free",
        providerID: "opencode",
      })
    ).toBe("HY")
    expect(inferModelFamilyGroup({ modelID: "tencent/hunyuan-turbos", name: "Hunyuan TurboS" })).toBe("HY")
    expect(inferModelFamilyGroup({ modelID: "openrouter/hybrid-1", name: "Hybrid 1" })).toBe("Other")
    expect(inferModelFamilyGroup({ modelID: "custom-writer-v1", name: "Custom Writer" })).toBe("Other")
  })

  it("sorts hy4 ahead of hy3 when releaseDate is absent", () => {
    const base = {
      providerID: "opencode",
      providerName: "OpenCode",
      free: true,
      releaseDate: null,
      status: "active" as const,
    }
    const sorted = [
      { ...base, modelID: "hy3-free", name: "HY 3" },
      { ...base, modelID: "hy4-flash-free", name: "HY 4 Flash" },
    ].toSorted(compareModelsNewestFirst)
    expect(sorted.map(item => item.modelID)).toEqual(["hy4-flash-free", "hy3-free"])
  })

  it("sorts models newest-first: active/beta/alpha before deprecated, releaseDate desc, numeric version desc, name asc", () => {
    const base = {
      providerID: "test",
      providerName: "Test",
      free: false,
    }
    const items: AgentModelOption[] = [
      { ...base, modelID: "claude-3-5-sonnet", name: "Claude 3.5 Sonnet", releaseDate: null, status: "active" },
      { ...base, modelID: "claude-deprecated", name: "Claude Legacy", releaseDate: "2026-01-01", status: "deprecated" },
      { ...base, modelID: "claude-sonnet-4-0", name: "Claude Sonnet 4.0", releaseDate: null, status: "active" },
      { ...base, modelID: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", releaseDate: null, status: "active" },
      { ...base, modelID: "gpt-5", name: "GPT-5", releaseDate: "2025-08-07", status: "active" },
      { ...base, modelID: "gemini-2.5-pro", name: "Gemini 2.5 Pro", releaseDate: "2025-03-25", status: "beta" },
    ]

    const sorted = items.toSorted(compareModelsNewestFirst)
    expect(sorted.map(item => item.modelID)).toEqual([
      "gpt-5",
      "gemini-2.5-pro",
      "claude-sonnet-4-5",
      "claude-sonnet-4-0",
      "claude-3-5-sonnet",
      "claude-deprecated",
    ])
  })

  it("skips remote models.dev calls on AgentService cold launch by default and enriches models once opted in", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-agent-catalog-"))
    cleanups.push(() => fs.rm(tempRoot, { recursive: true, force: true }))
    const workspaceDir = path.join(tempRoot, "workspace")
    await fs.mkdir(workspaceDir, { recursive: true })

    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({ sseHub, recentsPath: path.join(tempRoot, "recents.json") })
    await workspaceService.openWorkspace(workspaceDir)
    const settingsService = new SettingsService({
      workspaceService,
      sseHub,
      globalSettingsPath: path.join(tempRoot, "settings.json"),
    })
    const articleStore = new ArticleStore({ workspaceService, sseHub })
    const proposalStore = new ProposalStore({ workspaceService, sseHub })

    let fetchCalls = 0
    const fetchSpy = vi.fn<typeof fetch>().mockImplementation(async () => {
      fetchCalls += 1
      return Response.json(SAMPLE_MODELS_DEV_PAYLOAD, { status: 200 })
    })
    const catalogService = new ModelCatalogService({
      cachePath: path.join(tempRoot, "models-dev-cache.json"),
      fetchImpl: fetchSpy,
    })

    const providers: RawRuntimeProvider[] = [{ id: "openrouter", name: "OpenRouter" }]
    const rawModels: RawRuntimeModel[] = [
      {
        id: "deepseek/deepseek-r1:free",
        providerID: "openrouter",
        name: "DeepSeek R1",
        reasoning: true,
        supportsTools: false,
        inputCost: 0,
        outputCost: 0,
        contextLimit: 128_000,
        status: "active",
      },
      {
        id: "anthropic/claude-sonnet-4.5",
        providerID: "openrouter",
        name: "Claude Sonnet 4.5",
        reasoning: true,
        supportsTools: true,
        inputCost: 3,
        outputCost: 15,
        contextLimit: 200_000,
        status: "active",
      },
    ]

    const stubRuntime: AgentRuntime = {
      serverUrl: "http://127.0.0.1:4100",
      runtimeVersion: "2.4.2",
      isMcpRegistered: () => false,
      listProvidersAndModels: async () => ({ providers, models: rawModels, defaults: {} }),
      createSession: async () => ({ sessionId: "ses_1" }),
      listMessages: async () => [],
      sendPrompt: async () => undefined,
      abortSession: async () => true,
      subscribeEvents: (signal: AbortSignal): AsyncIterable<AgentRuntimeEvent> => ({
        [Symbol.asyncIterator]: () => ({
          async next(): Promise<IteratorResult<AgentRuntimeEvent, undefined>> {
            await new Promise<void>(resolve => {
              if (signal.aborted) {
                resolve()
                return
              }
              signal.addEventListener("abort", () => resolve(), { once: true })
            })
            return { value: undefined, done: true }
          },
        }),
      }),
      close: async () => undefined,
    }

    const agentService = new AgentService({
      workspaceService,
      articleStore,
      proposalStore,
      settingsService,
      modelCatalogService: catalogService,
      sseHub,
      getMcpEndpoint: () => null,
      binaryResolver: async () => "/usr/local/bin/opencode",
      runtimeFactory: async () => stubRuntime,
    })

    cleanups.push(async () => {
      await agentService.close()
      articleStore.dispose()
      await workspaceService.close()
      sseHub.closeAll()
    })

    // Cold launch with default settings (enrichModelsFromCatalog: false) makes zero outbound requests.
    const coldStatus = await agentService.getStatus()
    expect(fetchCalls).toBe(0)
    expect(coldStatus.models).toHaveLength(2)
    expect(coldStatus.models.map(model => model.releaseDate)).toEqual([null, null])

    // Opting in via settings enables models.dev enrichment on refresh.
    await settingsService.updateSettings({ agent: { enrichModelsFromCatalog: true } })
    const status = await agentService.getStatus({ refreshModels: true })
    expect(fetchCalls).toBe(1)
    expect(status.models).toHaveLength(2)
    // Claude Sonnet 4.5 (2025-09-29) sorts ahead of DeepSeek R1 (2025-01-20) even though DeepSeek is free.
    expect(status.models[0]).toMatchObject({
      modelID: "anthropic/claude-sonnet-4.5",
      family: "Claude",
      rawFamily: "claude-sonnet",
      releaseDate: "2025-09-29",
      reasoning: true,
      supportsTools: true,
      contextLimit: 200_000,
      inputCost: 3,
      outputCost: 15,
      status: "active",
    })
    expect(status.models[1]).toMatchObject({
      modelID: "deepseek/deepseek-r1:free",
      family: "DeepSeek",
      rawFamily: "deepseek-reasoner",
      releaseDate: "2025-01-20",
      free: true,
      reasoning: true,
      supportsTools: false,
    })
  })

  it("merges RawRuntimeModel optional metadata with catalog entries and distinguishes unknown cost from zero cost", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-fusion-"))
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }))
    const cachePath = path.join(tempDir, "cache.json")
    await fs.writeFile(cachePath, JSON.stringify(SAMPLE_MODELS_DEV_PAYLOAD), "utf8")

    const catalogService = new ModelCatalogService({ cachePath })
    const catalog = await catalogService.getCatalog({ allowRemoteFetch: false })

    // Unknown cost (`undefined`) must NOT be marked free, while explicit zero cost IS free.
    expect([
      isFreeModel("custom-model", { input: undefined, output: undefined }),
      isFreeModel("custom-model", { input: null, output: null }),
      isFreeModel("custom-model", { input: 0, output: 0 }),
      isFreeModel("openrouter/model:free", { input: undefined, output: undefined }),
    ]).toEqual([false, false, true, true])

    const fused = buildModelOptions({
      providers: [
        { id: "anthropic", name: "Anthropic" },
        { id: "google", name: "Google" },
        { id: "opencode", name: "OpenCode" },
      ],
      models: [
        {
          // Omitted cost, status, reasoning, tools, contextLimit -> enriched cleanly from models.dev.
          id: "gemini-2.5-pro",
          providerID: "google",
          name: "Gemini 2.5 Pro",
        },
        {
          // Explicit zero cost -> marked free without synthetic flags.
          id: "glm-5.3-flash",
          providerID: "opencode",
          name: "GLM 5.3 Flash",
          inputCost: 0,
          outputCost: 0,
        },
        {
          // Explicit runtime deprecated status is preserved even if catalog says active.
          id: "claude-sonnet-4-5-20250929",
          providerID: "anthropic",
          name: "Claude Sonnet 4.5",
          status: "deprecated",
        },
        {
          // Unknown model with omitted cost remains non-free with null costs.
          id: "mystery-model",
          providerID: "opencode",
          name: "Mystery Model",
        },
      ],
      catalog,
    })

    expect(fused.providers).toEqual([
      { id: "anthropic", name: "Anthropic", modelCount: 1, freeModelCount: 0 },
      { id: "google", name: "Google", modelCount: 1, freeModelCount: 0 },
      { id: "opencode", name: "OpenCode", modelCount: 2, freeModelCount: 1 },
    ])

    const gemini = fused.models.find(m => m.modelID === "gemini-2.5-pro")
    expect(gemini).toMatchObject({
      free: false,
      status: "beta",
      reasoning: true,
      supportsTools: true,
      contextLimit: 1_048_576,
      inputCost: 1.25,
      outputCost: 10,
      releaseDate: "2025-03-25",
    })

    const glm = fused.models.find(m => m.modelID === "glm-5.3-flash")
    expect(glm).toMatchObject({ free: true, inputCost: 0, outputCost: 0 })

    const mystery = fused.models.find(m => m.modelID === "mystery-model")
    expect(mystery).toMatchObject({ free: false, inputCost: null, outputCost: null, contextLimit: null })

    const claude = fused.models.find(m => m.modelID === "claude-sonnet-4-5-20250929")
    expect(claude?.status).toBe("deprecated")

    // Default selection prefers free opencode flash model and skips disabled providers.
    expect(selectDefaultModel(fused.models)).toEqual({ providerID: "opencode", modelID: "glm-5.3-flash" })
    expect(selectDefaultModel(fused.models, {}, ["opencode"])).toEqual({
      providerID: "google",
      modelID: "gemini-2.5-pro",
    })
  })
})
