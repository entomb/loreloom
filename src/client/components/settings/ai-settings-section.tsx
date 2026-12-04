import { useMemo, useState } from "react"
import { Pin, PinOff, RefreshCw, Search, X } from "lucide-react"
import type { AgentStatusResponse } from "@shared/api-contracts"
import type { AgentModelRef, StudioSettings, StudioSettingsPatch } from "@shared/domain-types"
import { SettingsDisclosure, ToggleSwitch } from "@/components/settings/settings-primitives"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { decodeModelKey, encodeModelKey } from "@/lib/studio-format"
import { cn } from "@/lib/utils"

function formatRuntimeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim().replace(/^opencode\s+/i, "")
  if (!trimmed) {
    return null
  }
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`
}

export interface AiSettingsSectionProps {
  settings: StudioSettings
  isSaving: boolean
  agentStatus: AgentStatusResponse | null
  isLoadingAgentStatus: boolean
  isReconnectingAgent: boolean
  onUpdateSettings: (patch: StudioSettingsPatch) => Promise<unknown>
  onReconnectAgent: () => Promise<AgentStatusResponse>
}

/** Settings → AI & Providers tab for OpenCode status, provider toggles, default/pinned models, opt-in catalog metadata, and connection overrides. */
export function AiSettingsSection({
  settings,
  isSaving,
  agentStatus,
  isLoadingAgentStatus,
  isReconnectingAgent,
  onUpdateSettings,
  onReconnectAgent,
}: AiSettingsSectionProps) {
  const [modelSearch, setModelSearch] = useState("")
  const [instructionsEdit, setInstructionsEdit] = useState<{ base: string; value: string } | null>(null)
  const [binaryEdit, setBinaryEdit] = useState<{ base: string; value: string } | null>(null)
  const [urlEdit, setUrlEdit] = useState<{ base: string; value: string } | null>(null)
  const [reconnectNote, setReconnectNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [pinnedDisclosureOpen, setPinnedDisclosureOpen] = useState(false)
  const [instructionsDisclosureOpen, setInstructionsDisclosureOpen] = useState(false)
  const [advancedDisclosureOpen, setAdvancedDisclosureOpen] = useState(false)

  const instructionsDraft =
    instructionsEdit && instructionsEdit.base === settings.agent.customSystemInstructions
      ? instructionsEdit.value
      : settings.agent.customSystemInstructions
  const binaryDraft =
    binaryEdit && binaryEdit.base === settings.agent.opencodeBinaryOverride
      ? binaryEdit.value
      : settings.agent.opencodeBinaryOverride
  const urlDraft =
    urlEdit && urlEdit.base === settings.agent.opencodeUrlOverride ? urlEdit.value : settings.agent.opencodeUrlOverride

  const disabledProviderSet = useMemo(
    () => new Set(settings.agent.disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean)),
    [settings.agent.disabledProviders]
  )

  const enabledModels = useMemo(
    () => (agentStatus?.models ?? []).filter(model => !disabledProviderSet.has(model.providerID.trim().toLowerCase())),
    [agentStatus?.models, disabledProviderSet]
  )

  const visiblePinnedModels = useMemo(
    () => settings.agent.pinnedModels.filter(ref => !disabledProviderSet.has(ref.providerID.trim().toLowerCase())),
    [disabledProviderSet, settings.agent.pinnedModels]
  )

  const pinnedKeys = useMemo(
    () => new Set(settings.agent.pinnedModels.map(encodeModelKey)),
    [settings.agent.pinnedModels]
  )

  const filteredModels = useMemo(() => {
    const needle = modelSearch.trim().toLowerCase()
    const matches = needle
      ? enabledModels.filter(
          model =>
            model.name.toLowerCase().includes(needle) ||
            model.modelID.toLowerCase().includes(needle) ||
            model.providerName.toLowerCase().includes(needle) ||
            model.providerID.toLowerCase().includes(needle)
        )
      : enabledModels
    return matches.slice(0, 30)
  }, [enabledModels, modelSearch])

  const groupedModelsForSelect = useMemo(() => {
    const groups = new Map<string, { providerName: string; models: NonNullable<AgentStatusResponse["models"]> }>()
    for (const model of enabledModels) {
      const existing = groups.get(model.providerID)
      if (existing) {
        existing.models.push(model)
      } else {
        groups.set(model.providerID, { providerName: model.providerName, models: [model] })
      }
    }
    return [...groups.entries()]
  }, [enabledModels])

  const discoveredProviders = useMemo(() => agentStatus?.providers ?? [], [agentStatus?.providers])
  const enabledProviderCount = useMemo(
    () => discoveredProviders.filter(provider => !disabledProviderSet.has(provider.id.trim().toLowerCase())).length,
    [disabledProviderSet, discoveredProviders]
  )
  const allProvidersDisabled = discoveredProviders.length > 0 && enabledProviderCount === 0

  const activeDefaultModel =
    settings.agent.defaultModel && !disabledProviderSet.has(settings.agent.defaultModel.providerID.trim().toLowerCase())
      ? settings.agent.defaultModel
      : null

  const instructionsDirty = instructionsDraft.trim() !== settings.agent.customSystemInstructions.trim()
  const overridesDirty =
    binaryDraft.trim() !== settings.agent.opencodeBinaryOverride.trim() ||
    urlDraft.trim() !== settings.agent.opencodeUrlOverride.trim()

  const handleToggleProvider = (providerId: string, enabled: boolean): void => {
    const normalizedId = providerId.trim().toLowerCase()
    if (!normalizedId) {
      return
    }
    const existing = settings.agent.disabledProviders
    const nextDisabled = enabled
      ? existing.filter(id => id.trim().toLowerCase() !== normalizedId)
      : existing.some(id => id.trim().toLowerCase() === normalizedId)
        ? existing
        : [...existing, normalizedId]
    void onUpdateSettings({ agent: { disabledProviders: nextDisabled } })
  }

  const handleTogglePinModel = (ref: AgentModelRef): void => {
    const key = encodeModelKey(ref)
    const exists = settings.agent.pinnedModels.some(item => encodeModelKey(item) === key)
    const nextPinned = exists
      ? settings.agent.pinnedModels.filter(item => encodeModelKey(item) !== key)
      : [...settings.agent.pinnedModels, ref]
    void onUpdateSettings({ agent: { pinnedModels: nextPinned } })
  }

  const handleSaveInstructions = async (): Promise<void> => {
    await onUpdateSettings({
      agent: { customSystemInstructions: instructionsDraft.trim() },
    })
    setInstructionsEdit(null)
  }

  const handleSaveAndReconnect = async (): Promise<void> => {
    setReconnectNote(null)
    if (overridesDirty) {
      const saved = await onUpdateSettings({
        agent: {
          opencodeBinaryOverride: binaryDraft.trim(),
          opencodeUrlOverride: urlDraft.trim(),
        },
      })
      if (!saved) {
        return
      }
      setBinaryEdit(null)
      setUrlEdit(null)
    }

    const freshStatus = await onReconnectAgent()
    if (freshStatus.state === "ready") {
      setReconnectNote({
        ok: true,
        text: `Connected · ${freshStatus.providers.length} ${freshStatus.providers.length === 1 ? "provider" : "providers"}, ${freshStatus.models.length} models`,
      })
    } else {
      setReconnectNote({
        ok: false,
        text: freshStatus.reason ?? "OpenCode runtime is unavailable.",
      })
    }
  }

  const runtimeStatusDot =
    agentStatus?.state === "ready"
      ? "bg-status-ok"
      : agentStatus?.state === "starting" || isLoadingAgentStatus || isReconnectingAgent
        ? "bg-status-warn"
        : "bg-muted-foreground/50"

  const runtimeStatusLabel = isReconnectingAgent
    ? "Reconnecting..."
    : isLoadingAgentStatus
      ? "Checking..."
      : agentStatus?.state === "ready"
        ? "Connected"
        : agentStatus?.state === "starting"
          ? "Starting..."
          : agentStatus?.state === "unavailable"
            ? "Unavailable"
            : "Error"

  const formattedRuntimeVersion = formatRuntimeVersion(agentStatus?.runtimeVersion)
  const mcpToolCount = agentStatus?.mcpToolCount ?? 6
  const mcpStatusLabel = isLoadingAgentStatus ? "checking" : (agentStatus?.mcpStatus ?? "unavailable")
  const advancedSummary = `MCP · ${mcpToolCount} tools · ${mcpStatusLabel}`
  const instructionsSummary = settings.agent.customSystemInstructions.trim().length > 0 ? "Active" : "Not set"
  const pinnedSummary = `${visiblePinnedModels.length} pinned`

  return (
    <div className="space-y-5">
      <section className="space-y-1.5">
        <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className={cn("size-2 shrink-0 rounded-full", runtimeStatusDot)} />
            <span className="truncate text-xs font-medium text-foreground">
              OpenCode{formattedRuntimeVersion ? ` ${formattedRuntimeVersion}` : ""}
            </span>
            <span className="text-border-strong">·</span>
            <span className="shrink-0 text-[11px] text-muted-foreground">{runtimeStatusLabel}</span>
          </div>

          <Button
            variant="outline"
            size="xs"
            disabled={isReconnectingAgent}
            onClick={() => void handleSaveAndReconnect()}
            className="shrink-0"
          >
            <RefreshCw className={cn("size-3", isReconnectingAgent && "animate-spin")} />
            <span>{isReconnectingAgent ? "Reconnecting..." : "Reconnect"}</span>
          </Button>
        </div>

        {reconnectNote ? (
          <p
            className={cn(
              "px-1 text-[11px] leading-snug",
              reconnectNote.ok ? "text-muted-foreground" : "text-status-error"
            )}
          >
            {reconnectNote.text}
          </p>
        ) : agentStatus?.reason ? (
          <p className="px-1 text-[11px] leading-snug text-muted-foreground">{agentStatus.reason}</p>
        ) : null}
      </section>

      <section className="space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-foreground">Providers</h3>
            <p className="mt-0.5 text-[11px] text-foreground-subtle/75">
              Choose which providers appear in Loreloom. API keys stay in OpenCode.
            </p>
          </div>
          {discoveredProviders.length > 0 ? (
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
              {enabledProviderCount === discoveredProviders.length
                ? `${enabledProviderCount} enabled`
                : `${enabledProviderCount}/${discoveredProviders.length} enabled`}
            </span>
          ) : null}
        </div>

        {discoveredProviders.length > 0 ? (
          <div className="divide-y divide-border/70 overflow-hidden rounded-md border border-border bg-panel/35">
            {discoveredProviders.map(provider => {
              const isDisabled = disabledProviderSet.has(provider.id.trim().toLowerCase())
              const isEnabled = !isDisabled
              return (
                <div
                  key={provider.id}
                  className={cn(
                    "flex items-center justify-between gap-3 px-3.5 py-2.5 transition-opacity",
                    isDisabled && "opacity-55"
                  )}
                >
                  <div className="flex min-w-0 items-baseline gap-2">
                    <span className="truncate text-xs font-medium text-foreground">{provider.name}</span>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {provider.modelCount} {provider.modelCount === 1 ? "model" : "models"}
                      {provider.freeModelCount > 0 ? ` · ${provider.freeModelCount} free` : ""}
                    </span>
                  </div>
                  <Switch
                    checked={isEnabled}
                    onCheckedChange={next => handleToggleProvider(provider.id, next)}
                    ariaLabel={`Enable ${provider.name}`}
                  />
                </div>
              )
            })}
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-border bg-panel/30 px-3.5 py-3 text-[11px] text-foreground-subtle/75">
            No providers found. Run{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-foreground">
              opencode auth login
            </code>
            , then click <strong className="font-medium text-foreground">Reconnect</strong>.
          </div>
        )}

        {allProvidersDisabled ? (
          <p className="px-1 text-[11px] text-foreground-subtle/75">
            All providers are disabled. Enable at least one to use chat.
          </p>
        ) : null}
      </section>

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
        <div className="min-w-0">
          <label htmlFor="settings-default-model" className="text-xs font-medium text-foreground">
            Default Model
          </label>
          <p className="mt-0.5 text-[11px] text-foreground-subtle/75">Used for new chat sessions.</p>
        </div>
        <select
          id="settings-default-model"
          disabled={allProvidersDisabled}
          value={activeDefaultModel ? encodeModelKey(activeDefaultModel) : ""}
          onChange={event => {
            const decoded = event.target.value ? decodeModelKey(event.target.value) : null
            void onUpdateSettings({ agent: { defaultModel: decoded } })
          }}
          className="h-8 max-w-64 rounded-md border border-border bg-background px-2.5 font-mono text-[11px] text-foreground outline-none focus:border-ring disabled:cursor-not-allowed disabled:opacity-55"
        >
          <option value="">{allProvidersDisabled ? "No enabled providers" : "Auto (Recommended)"}</option>
          {activeDefaultModel &&
          !enabledModels.some(
            m => m.providerID === activeDefaultModel.providerID && m.modelID === activeDefaultModel.modelID
          ) ? (
            <option value={encodeModelKey(activeDefaultModel)}>
              {activeDefaultModel.providerID} / {activeDefaultModel.modelID} (saved)
            </option>
          ) : null}
          {groupedModelsForSelect.map(([providerId, group]) => (
            <optgroup key={providerId} label={group.providerName}>
              {group.models.map(model => (
                <option key={encodeModelKey(model)} value={encodeModelKey(model)}>
                  {model.name}
                  {model.free ? " (free)" : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </section>

      {/* Opt-in models.dev Catalog Metadata Toggle (Task 10 zero-telemetry invariant) */}
      <section>
        <ToggleSwitch
          checked={settings.agent.enrichModelsFromCatalog}
          disabled={isSaving}
          onCheckedChange={next => void onUpdateSettings({ agent: { enrichModelsFromCatalog: next } })}
          label="Fetch model metadata from models.dev"
          description="Off by default. Enriches the model picker with release dates, pricing, and context limits."
        />
      </section>

      <section className="space-y-2">
        <SettingsDisclosure
          id="pinned-models"
          title="Pinned Models"
          summary={pinnedSummary}
          open={pinnedDisclosureOpen}
          onToggle={() => setPinnedDisclosureOpen(open => !open)}
        >
          <div className="space-y-2.5">
            <p className="text-[11px] text-foreground-subtle/75">
              Keep favorite models at the top of the model picker.
            </p>

            {visiblePinnedModels.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {visiblePinnedModels.map(ref => {
                  const key = encodeModelKey(ref)
                  const match = enabledModels.find(m => m.providerID === ref.providerID && m.modelID === ref.modelID)
                  return (
                    <span
                      key={key}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] text-foreground"
                    >
                      <Pin className="size-2.5 text-muted-foreground" />
                      <span className="font-medium">{match?.name ?? ref.modelID}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {match?.providerName ?? ref.providerID}
                      </span>
                      <button
                        type="button"
                        aria-label={`Unpin ${match?.name ?? ref.modelID}`}
                        onClick={() => handleTogglePinModel(ref)}
                        className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                      >
                        <X className="size-2.5" />
                      </button>
                    </span>
                  )
                })}
              </div>
            ) : null}

            {enabledModels.length > 0 ? (
              <div className="space-y-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    value={modelSearch}
                    onChange={event => setModelSearch(event.target.value)}
                    placeholder="Filter models..."
                    aria-label="Filter models to pin"
                    className="h-8 w-full rounded-md border border-border bg-background pr-3 pl-8 text-xs text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring"
                  />
                </div>

                <div className="max-h-44 divide-y divide-border/50 overflow-y-auto rounded-md border border-border bg-background/50">
                  {filteredModels.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[11px] text-foreground-subtle/70">
                      No models match &ldquo;{modelSearch}&rdquo;.
                    </div>
                  ) : (
                    filteredModels.map(model => {
                      const key = encodeModelKey(model)
                      const isPinned = pinnedKeys.has(key)
                      return (
                        <div
                          key={key}
                          className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs hover:bg-surface-hover/50"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">{model.name}</span>
                              {model.free ? (
                                <span className="rounded border border-border bg-muted/60 px-1 font-mono text-[9px] text-muted-foreground">
                                  free
                                </span>
                              ) : null}
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {model.providerName} · {model.modelID}
                            </div>
                          </div>
                          <Button
                            variant={isPinned ? "secondary" : "ghost"}
                            size="xs"
                            onClick={() =>
                              handleTogglePinModel({ providerID: model.providerID, modelID: model.modelID })
                            }
                            className="shrink-0"
                          >
                            {isPinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
                            <span>{isPinned ? "Pinned" : "Pin"}</span>
                          </Button>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-foreground-subtle/70">
                {allProvidersDisabled
                  ? "Enable a provider above to browse models."
                  : "Connect OpenCode to browse models."}
              </p>
            )}
          </div>
        </SettingsDisclosure>

        <SettingsDisclosure
          id="writing-instructions"
          title="Writing Instructions"
          summary={instructionsSummary}
          open={instructionsDisclosureOpen}
          onToggle={() => setInstructionsDisclosureOpen(open => !open)}
        >
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="settings-system-instructions" className="text-[11px] text-foreground-subtle/75">
                Added to every chat turn.
              </label>
              {instructionsDirty ? (
                <Button variant="secondary" size="xs" onClick={() => void handleSaveInstructions()}>
                  Save
                </Button>
              ) : null}
            </div>
            <textarea
              id="settings-system-instructions"
              rows={4}
              value={instructionsDraft}
              onChange={event =>
                setInstructionsEdit({
                  base: settings.agent.customSystemInstructions,
                  value: event.target.value,
                })
              }
              onBlur={() => {
                if (instructionsDirty) {
                  void handleSaveInstructions()
                }
              }}
              placeholder="Optional style notes for the assistant..."
              className="w-full resize-y rounded-md border border-border bg-background p-2.5 text-xs leading-relaxed text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring"
            />
          </div>
        </SettingsDisclosure>

        <SettingsDisclosure
          id="advanced-connection"
          title="Advanced Connection & MCP"
          summary={advancedSummary}
          open={advancedDisclosureOpen}
          onToggle={() => setAdvancedDisclosureOpen(open => !open)}
        >
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-2 rounded-md border border-border/80 bg-background/60 p-2.5 font-mono text-[11px] sm:grid-cols-3">
              <div className="min-w-0">
                <div className="text-[9px] uppercase tracking-[0.06em] text-muted-foreground">Binary Path</div>
                <div title={agentStatus?.binaryPath ?? undefined} className="mt-0.5 truncate text-foreground">
                  {agentStatus?.binaryPath ?? "(auto-discovered)"}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[9px] uppercase tracking-[0.06em] text-muted-foreground">Server URL</div>
                <div title={agentStatus?.serverUrl ?? undefined} className="mt-0.5 truncate text-foreground">
                  {agentStatus?.serverUrl ?? "(not connected)"}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[9px] uppercase tracking-[0.06em] text-muted-foreground">Loreloom MCP</div>
                <div className="mt-0.5 truncate text-foreground">
                  {mcpToolCount} tools · {mcpStatusLabel}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="settings-opencode-bin"
                  className="font-mono text-[10px] font-medium uppercase tracking-[0.06em] text-muted-foreground"
                >
                  OPENCODE_BIN Override
                </label>
                <input
                  id="settings-opencode-bin"
                  type="text"
                  value={binaryDraft}
                  onChange={event =>
                    setBinaryEdit({
                      base: settings.agent.opencodeBinaryOverride,
                      value: event.target.value,
                    })
                  }
                  placeholder="/usr/local/bin/opencode (optional)"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-[11px] text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="settings-opencode-url"
                  className="font-mono text-[10px] font-medium uppercase tracking-[0.06em] text-muted-foreground"
                >
                  OPENCODE_URL Override
                </label>
                <input
                  id="settings-opencode-url"
                  type="text"
                  value={urlDraft}
                  onChange={event =>
                    setUrlEdit({
                      base: settings.agent.opencodeUrlOverride,
                      value: event.target.value,
                    })
                  }
                  placeholder="http://127.0.0.1:4096 (optional)"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-[11px] text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <Button
                variant={overridesDirty ? "default" : "outline"}
                size="xs"
                disabled={isReconnectingAgent}
                onClick={() => void handleSaveAndReconnect()}
              >
                <RefreshCw className={cn("size-3", isReconnectingAgent && "animate-spin")} />
                <span>{overridesDirty ? "Save & Reconnect" : "Apply & Reconnect"}</span>
              </Button>
            </div>
          </div>
        </SettingsDisclosure>
      </section>
    </div>
  )
}
