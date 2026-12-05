import type { AgentStatusResponse } from "../../shared/api-contracts.js"
import type {
  AgentMcpStatus,
  AgentModelOption,
  AgentModelRef,
  AgentProviderSummary,
  AgentSettings,
} from "../../shared/domain-types.js"
import type {
  AgentRuntime,
  AgentRuntimeEvent,
  AgentRuntimeFactory,
  AgentRuntimeProvider,
  McpEndpointInfo,
  RuntimeExitDetail,
} from "./agent-runtime.js"
import { AgentRuntimeUnavailableError, formatAgentErrorMessage, runRuntimeEventStream } from "./agent-runtime.js"
import type { Logger } from "../lib/logger.js"
import { defaultLogger } from "../lib/logger.js"
import { applyRecommendedModelFlag, buildModelOptions } from "./model-catalog-service.js"
import type { ModelCatalogService } from "./model-catalog-service.js"

const DEFAULT_EVENT_STREAM_RECONNECT_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000]

/** Options for `AgentRuntimeHost` coordinating runtime connection state, model catalog discovery, and SSE subscription. */
export interface AgentRuntimeHostOptions {
  provider: AgentRuntimeProvider
  modelCatalogService: ModelCatalogService
  runtimeFactory?: AgentRuntimeFactory
  explicitUrl: string | null
  eventStreamReconnectDelaysMs?: readonly number[]
  logger?: Logger
  getMcpEndpoint: () => McpEndpointInfo | null
  getWorkspacePath: () => string | null
  readAgentSettings: () => Promise<AgentSettings | null>
  onEvent: (event: AgentRuntimeEvent) => void
  onStreamDrop: (reason: string) => void
  onRuntimeExited: (detail: RuntimeExitDetail) => void
}

/**
 * Manages the active `AgentRuntime` connection lifecycle: lazy startup, reconnect, unexpected-exit
 * recovery, model catalog fusion/refresh, and resilient SSE event stream consumption.
 */
export class AgentRuntimeHost {
  private readonly provider: AgentRuntimeProvider
  private readonly modelCatalogService: ModelCatalogService
  private readonly runtimeFactory: AgentRuntimeFactory
  private readonly usesDefaultProvider: boolean
  private readonly explicitUrl: string | null
  private readonly eventStreamReconnectDelaysMs: readonly number[]
  private readonly logger: Logger
  private readonly getMcpEndpoint: () => McpEndpointInfo | null
  private readonly getWorkspacePath: () => string | null
  private readonly readAgentSettings: () => Promise<AgentSettings | null>
  private readonly onEvent: (event: AgentRuntimeEvent) => void
  private readonly onStreamDrop: (reason: string) => void
  private readonly onRuntimeExited: (detail: RuntimeExitDetail) => void

  private runtime: AgentRuntime | null = null
  private startPromise: Promise<void> | null = null
  private eventStreamAbort: AbortController | null = null
  private state: AgentStatusResponse["state"] = "unavailable"
  private statusReason: string | null = null
  private binaryPath: string | null = null
  private runtimeVersion: string | null = null
  private providers: AgentProviderSummary[] = []
  private models: AgentModelOption[] = []
  private providerDefaults: Record<string, string> = {}
  private defaultModel: AgentModelRef | null = null
  private workspaceModelsStale = false
  private disposed = false

  constructor(options: AgentRuntimeHostOptions) {
    this.provider = options.provider
    this.modelCatalogService = options.modelCatalogService
    this.usesDefaultProvider = options.runtimeFactory === undefined
    this.runtimeFactory = options.runtimeFactory ?? (params => this.provider.startRuntime(params))
    this.explicitUrl = options.explicitUrl
    this.eventStreamReconnectDelaysMs =
      options.eventStreamReconnectDelaysMs && options.eventStreamReconnectDelaysMs.length > 0
        ? options.eventStreamReconnectDelaysMs
        : DEFAULT_EVENT_STREAM_RECONNECT_DELAYS_MS
    this.logger = options.logger ?? defaultLogger.child("agent")
    this.getMcpEndpoint = options.getMcpEndpoint
    this.getWorkspacePath = options.getWorkspacePath
    this.readAgentSettings = options.readAgentSettings
    this.onEvent = options.onEvent
    this.onStreamDrop = options.onStreamDrop
    this.onRuntimeExited = options.onRuntimeExited
  }

  getRuntime(): AgentRuntime | null {
    return this.runtime
  }

  getStatusReason(): string | null {
    return this.statusReason
  }

  getModelPool(): {
    models: readonly AgentModelOption[]
    providerDefaults: Record<string, string>
    defaultModel: AgentModelRef | null
  } {
    return {
      models: this.models,
      providerDefaults: this.providerDefaults,
      defaultModel: this.defaultModel,
    }
  }

  markModelsStale(): void {
    if (this.runtime) {
      this.workspaceModelsStale = true
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.runtime || this.disposed) {
      return
    }
    if (this.startPromise) {
      await this.startPromise
      return
    }
    this.startPromise = this.startRuntime()
    try {
      await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  async getStatus(activeTurnPaths: string[], options: { refreshModels?: boolean } = {}): Promise<AgentStatusResponse> {
    if (!this.runtime && !this.disposed && (this.state !== "error" || options.refreshModels === true)) {
      await this.ensureStarted()
    } else if (this.runtime && (options.refreshModels || this.workspaceModelsStale)) {
      this.workspaceModelsStale = false
      await this.refreshModelsSafe()
    } else if (this.runtime && this.models.length > 0) {
      const agentSettings = await this.readAgentSettings()
      this.applyRecommendedDefault(agentSettings?.disabledProviders ?? [])
    }

    const isUnavailableOrError = this.state === "unavailable" || this.state === "error"
    const setupGuidance = isUnavailableOrError
      ? this.provider.getSetupGuidance({
          binaryPath: this.binaryPath,
          reason: this.statusReason,
        })
      : null

    return {
      state: this.state,
      reason: this.statusReason,
      setupInstructions: setupGuidance?.instructions ?? null,
      ...(setupGuidance ? { setupCommands: setupGuidance.commands } : {}),
      binaryPath: this.binaryPath,
      serverUrl: this.runtime?.serverUrl ?? null,
      runtimeVersion: this.runtimeVersion,
      mcpStatus: this.computeMcpStatus(),
      providers: this.providers.map(item => ({ ...item })),
      models: this.models.map(item => ({ ...item })),
      defaultModel: this.defaultModel ? { ...this.defaultModel } : null,
      activeTurnPaths,
    }
  }

  async reconnect(beforeClose: () => void, getActiveTurnPaths: () => string[]): Promise<AgentStatusResponse> {
    if (this.disposed) {
      return this.getStatus(getActiveTurnPaths())
    }
    // Wait for any in-flight startup attempt before tearing down so handles never leak.
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined)
    }

    beforeClose()
    this.stopEventStream()

    const runtimeToClose = this.runtime
    this.resetRuntimeState("unavailable", null, null)
    this.workspaceModelsStale = false

    if (runtimeToClose) {
      await runtimeToClose.close().catch(error => {
        this.logger.warn(`Failed to close previous ${this.provider.displayName} during reconnect`, {
          error: formatAgentErrorMessage(error),
        })
      })
    }

    return this.getStatus(getActiveTurnPaths(), { refreshModels: true })
  }

  async close(): Promise<void> {
    this.disposed = true
    this.stopEventStream()
    const runtimeToClose = this.runtime
    this.runtime = null
    if (runtimeToClose) {
      await runtimeToClose.close().catch(error => {
        this.logger.warn(`Failed to close ${this.provider.displayName} cleanly`, {
          error: formatAgentErrorMessage(error),
        })
      })
    }
  }

  private computeMcpStatus(): AgentMcpStatus {
    if (this.state !== "ready" || !this.runtime) {
      return "unavailable"
    }
    if (!this.getMcpEndpoint()) {
      return "not-configured"
    }
    return this.runtime.isMcpRegistered() ? "connected" : "registered"
  }

  private async startRuntime(): Promise<void> {
    this.state = "starting"
    this.statusReason = null

    try {
      const agentSettings = await this.readAgentSettings()
      const launchTarget = await this.provider.resolveLaunchTarget({
        settings: agentSettings,
        explicitUrl: this.explicitUrl,
        validateBinaryOverride: this.usesDefaultProvider,
      })

      if (!launchTarget.ok) {
        this.resetRuntimeState(launchTarget.state, launchTarget.reason, launchTarget.binaryPath)
        return
      }
      this.binaryPath = launchTarget.binaryPath

      let startedRuntime: AgentRuntime | null = null
      const runtime = await this.runtimeFactory({
        binaryPath: launchTarget.binaryPath,
        opencodeUrl: launchTarget.opencodeUrl,
        mcpEndpoint: this.getMcpEndpoint(),
        workspacePath: this.getWorkspacePath(),
        onRuntimeExited: detail => {
          if (startedRuntime) {
            this.handleRuntimeExited(startedRuntime, detail)
          }
        },
      })
      startedRuntime = runtime

      if (this.disposed) {
        await runtime.close()
        return
      }

      this.runtime = runtime
      this.runtimeVersion = runtime.runtimeVersion
      await this.refreshModelsSafe()
      // Guard in case the supervised child exited while refreshModelsSafe() was awaiting.
      if (this.disposed || this.runtime !== runtime) {
        return
      }
      this.state = "ready"
      this.statusReason = null
      this.startEventSubscription(runtime)
    } catch (error) {
      const state = error instanceof AgentRuntimeUnavailableError ? "unavailable" : "error"
      const reason =
        error instanceof AgentRuntimeUnavailableError
          ? formatAgentErrorMessage(error)
          : `Failed to start ${this.provider.displayName}: ${formatAgentErrorMessage(error)}`
      this.resetRuntimeState(state, reason, this.binaryPath)
    }
  }

  private resetRuntimeState(state: "unavailable" | "error", reason: string | null, binaryPath: string | null): void {
    this.binaryPath = binaryPath
    this.runtime = null
    this.runtimeVersion = null
    this.state = state
    this.statusReason = reason
    this.providers = []
    this.models = []
    this.providerDefaults = {}
    this.defaultModel = null
  }

  private handleRuntimeExited(exitedRuntime: AgentRuntime, detail: RuntimeExitDetail): void {
    if (this.disposed || this.runtime !== exitedRuntime) {
      return
    }
    this.stopEventStream()
    this.runtime = null
    this.state = "error"
    this.statusReason = detail.reason
    this.onRuntimeExited(detail)
  }

  private async refreshModelsSafe(): Promise<void> {
    if (!this.runtime) {
      return
    }
    try {
      const workspacePath = this.getWorkspacePath() ?? undefined
      const agentSettings = await this.readAgentSettings()
      const allowRemoteFetch = agentSettings?.enrichModelsFromCatalog === true
      const [discovered, catalog] = await Promise.all([
        this.runtime.listProvidersAndModels(workspacePath),
        this.modelCatalogService.getCatalog({ allowRemoteFetch }).catch(() => null),
      ])

      const fused = buildModelOptions({ providers: discovered.providers, models: discovered.models, catalog })
      this.providers = fused.providers
      this.providerDefaults = { ...discovered.defaults }
      this.models = fused.models
      this.applyRecommendedDefault(agentSettings?.disabledProviders ?? [])
    } catch (error) {
      this.logger.warn(`Unable to list ${this.provider.displayName} models`, {
        error: formatAgentErrorMessage(error),
      })
    }
  }

  private applyRecommendedDefault(disabledProviders: readonly string[]): void {
    const applied = applyRecommendedModelFlag(this.models, this.providerDefaults, disabledProviders)
    this.defaultModel = applied.defaultModel
    this.models = applied.models
  }

  private stopEventStream(): void {
    if (this.eventStreamAbort) {
      this.eventStreamAbort.abort()
      this.eventStreamAbort = null
    }
  }

  private startEventSubscription(runtime: AgentRuntime): void {
    this.stopEventStream()
    const abortController = new AbortController()
    this.eventStreamAbort = abortController
    void runRuntimeEventStream({
      runtime,
      signal: abortController.signal,
      reconnectDelaysMs: this.eventStreamReconnectDelaysMs,
      shouldContinue: () => !this.disposed && this.runtime === runtime,
      onEvent: this.onEvent,
      onStreamDrop: this.onStreamDrop,
      onReconnectExhausted: reason => {
        this.state = "error"
        this.statusReason = reason
      },
      logger: this.logger,
    })
  }
}
