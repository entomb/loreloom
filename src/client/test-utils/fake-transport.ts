import { createElement } from "react"
import type { ComponentType, ReactNode } from "react"
import type { SseEventMap, SseEventName } from "@shared/api-contracts"
import type { EventSourceLike, LoreloomTransport, SseEventListener } from "@/lib/api"
import { LoreloomApiClient } from "@/lib/api"
import { LoreloomClientProvider } from "@/lib/api-context"
import { SseEventBus } from "@/lib/sse-event-bus"

/** Controllable in-memory `EventSourceLike` double for SSE transport and hook tests. */
export class FakeEventSource implements EventSourceLike {
  readonly url: string
  closed = false
  private readonly listeners = new Map<string, Set<SseEventListener>>()

  constructor(url = "/api/events") {
    this.url = url
  }

  addEventListener(type: string, listener: SseEventListener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: SseEventListener): void {
    const set = this.listeners.get(type)
    if (!set) {
      return
    }
    set.delete(listener)
    if (set.size === 0) {
      this.listeners.delete(type)
    }
  }

  close(): void {
    this.closed = true
  }

  /** Returns the active listener count for one event type, or total listeners across all types. */
  getListenerCount(type?: string): number {
    if (type !== undefined) {
      return this.listeners.get(type)?.size ?? 0
    }
    let total = 0
    for (const set of this.listeners.values()) {
      total += set.size
    }
    return total
  }

  /** Dispatches a typed JSON-serialized SSE message frame. */
  emit<K extends SseEventName>(type: K, payload: SseEventMap[K]): void {
    this.emitRaw(type, JSON.stringify(payload))
  }

  /** Dispatches a raw SSE string frame (e.g. malformed JSON). */
  emitRaw(type: string, data: string): void {
    const set = this.listeners.get(type)
    if (!set) {
      return
    }
    const event = new MessageEvent<string>(type, { data })
    const snapshot = [...set]
    for (const listener of snapshot) {
      listener(event)
    }
  }

  /** Dispatches a browser `error` event simulating an SSE disconnect/retry. */
  emitError(): void {
    const set = this.listeners.get("error")
    if (!set) {
      return
    }
    const event = new Event("error")
    const snapshot = [...set]
    for (const listener of snapshot) {
      listener(event)
    }
  }
}

/** In-memory `LoreloomTransport` double exposing opened `FakeEventSource` instances. */
export interface FakeLoreloomTransport extends LoreloomTransport {
  readonly eventSources: FakeEventSource[]
  getLatestEventSource: () => FakeEventSource | null
}

function unmockedMethod(name: string): () => Promise<never> {
  return async () => {
    throw new Error(`Unmocked LoreloomTransport method: ${name}`)
  }
}

/**
 * Builds an in-memory `LoreloomTransport` whose un-overridden async calls fail fast
 * and whose `openEventStream` / `subscribeEvents` use controllable `FakeEventSource` instances.
 */
export function createFakeTransport(overrides: Partial<LoreloomTransport> = {}): FakeLoreloomTransport {
  const eventSources: FakeEventSource[] = []

  const defaultOpenEventStream = (): FakeEventSource => {
    const source = new FakeEventSource("/api/events")
    eventSources.push(source)
    return source
  }

  const openEventStream = overrides.openEventStream ?? defaultOpenEventStream
  const sseDelegate = new LoreloomApiClient({
    createEventSource: () => openEventStream(),
  })

  return {
    getHealth: unmockedMethod("getHealth"),
    getUiState: unmockedMethod("getUiState"),
    updateUiState: unmockedMethod("updateUiState"),
    checkForUpdates: unmockedMethod("checkForUpdates"),
    browseDirectory: unmockedMethod("browseDirectory"),
    resolveTarget: unmockedMethod("resolveTarget"),
    getWorkspace: unmockedMethod("getWorkspace"),
    openWorkspace: unmockedMethod("openWorkspace"),
    initializeWorkspace: unmockedMethod("initializeWorkspace"),
    readFile: unmockedMethod("readFile"),
    searchWorkspace: unmockedMethod("searchWorkspace"),
    writeFile: unmockedMethod("writeFile"),
    getArticle: unmockedMethod("getArticle"),
    updateArticleContext: unmockedMethod("updateArticleContext"),
    updateArticleBlueprint: unmockedMethod("updateArticleBlueprint"),
    reorderDraft: unmockedMethod("reorderDraft"),
    deleteSection: unmockedMethod("deleteSection"),
    reconcileArticle: unmockedMethod("reconcileArticle"),
    createFile: unmockedMethod("createFile"),
    createFolder: unmockedMethod("createFolder"),
    moveEntry: unmockedMethod("moveEntry"),
    deleteEntry: unmockedMethod("deleteEntry"),
    listHistory: unmockedMethod("listHistory"),
    createHistoryCheckpoint: unmockedMethod("createHistoryCheckpoint"),
    getHistoryDiff: unmockedMethod("getHistoryDiff"),
    restoreHistoryRevision: unmockedMethod("restoreHistoryRevision"),
    getSettings: unmockedMethod("getSettings"),
    updateSettings: unmockedMethod("updateSettings"),
    resetSettings: unmockedMethod("resetSettings"),
    listSkills: unmockedMethod("listSkills"),
    searchRemoteSkills: unmockedMethod("searchRemoteSkills"),
    installSkill: unmockedMethod("installSkill"),
    removeSkill: unmockedMethod("removeSkill"),
    readSkillContent: unmockedMethod("readSkillContent"),
    getAgentStatus: unmockedMethod("getAgentStatus"),
    reconnectAgent: unmockedMethod("reconnectAgent"),
    getAgentChat: unmockedMethod("getAgentChat"),
    sendAgentMessage: unmockedMethod("sendAgentMessage"),
    cancelAgentTurn: unmockedMethod("cancelAgentTurn"),
    resetAgentChat: unmockedMethod("resetAgentChat"),
    selectAgentSession: unmockedMethod("selectAgentSession"),
    deleteAgentSession: unmockedMethod("deleteAgentSession"),
    listProposals: unmockedMethod("listProposals"),
    acceptProposal: unmockedMethod("acceptProposal"),
    acceptAllProposals: unmockedMethod("acceptAllProposals"),
    rejectProposal: unmockedMethod("rejectProposal"),
    openEventStream,
    subscribeEvents: handlers => sseDelegate.subscribeEvents(handlers),
    ...overrides,
    eventSources,
    getLatestEventSource: () => eventSources[eventSources.length - 1] ?? null,
  }
}

export interface ClientTestWrapperOptions {
  transport?: LoreloomTransport
  sseBus?: SseEventBus
  autoStartSse?: boolean
}

/** Creates a React Testing Library wrapper component backed by `LoreloomClientProvider`. */
export function createClientTestWrapper(
  options: ClientTestWrapperOptions = {}
): ComponentType<{ children: ReactNode }> {
  const api = options.transport ?? createFakeTransport()
  const sseBus = options.sseBus ?? new SseEventBus(api)
  const autoStartSse = options.autoStartSse ?? true

  return function ClientTestWrapper({ children }: { children: ReactNode }) {
    return createElement(LoreloomClientProvider, { api, sseBus, autoStartSse }, children)
  }
}
