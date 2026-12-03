import { useMemo, useState } from "react"
import type { ReactNode } from "react"
import {
  AlertCircle,
  BookOpen,
  Bug,
  Check,
  ChevronRight,
  Code2,
  Download,
  ExternalLink,
  Info,
  Keyboard,
  Loader2,
  Minus,
  Palette,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  SlidersHorizontal,
  Sparkles,
  Tag,
  X,
} from "lucide-react"
import type { AgentStatusResponse } from "@shared/api-contracts"
import type {
  AgentModelRef,
  AutosaveDelayMs,
  DefaultCenterView,
  DefaultDiffLayout,
  EditorFontFamily,
  ProseWidth,
  StudioSettings,
  StudioSettingsPatch,
  UiDensity,
} from "@shared/domain-types"
import { SkillsSettingsSection } from "@/components/skills-settings-section"
import { UpdatesSettingsSection } from "@/components/updates-settings-section"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { SkillsController } from "@/hooks/use-skills"
import type { UpdateCheckController } from "@/hooks/use-update-check"
import type { ThemeDefinition } from "@/lib/themes"
import { DARK_THEMES, LIGHT_THEMES, THEME_DEFINITIONS } from "@/lib/themes"
import { cn } from "@/lib/utils"

export type SettingsSection = "appearance" | "editor" | "ai" | "skills" | "updates" | "shortcuts" | "about"

export interface SettingsModalProps {
  open: boolean
  initialSection?: SettingsSection
  onOpenChange: (open: boolean) => void
  settings: StudioSettings
  isSaving: boolean
  error: string | null
  globalSettingsPath: string | null
  workspaceSettingsPath: string | null
  hasWorkspaceOverrides: boolean
  agentStatus: AgentStatusResponse | null
  isLoadingAgentStatus: boolean
  isReconnectingAgent: boolean
  skillsController: SkillsController
  updateController: UpdateCheckController
  appVersion: string | null
  isElectron?: boolean
  runtimeHostLabel?: string | null
  onUpdateSettings: (patch: StudioSettingsPatch) => Promise<unknown>
  onResetSettings: () => Promise<unknown>
  onReconnectAgent: () => Promise<AgentStatusResponse>
  onClearError: () => void
}

interface ShortcutItem {
  category: string
  action: string
  description: string
  keys: string[]
}

const KEYBOARD_SHORTCUTS: readonly ShortcutItem[] = [
  {
    category: "Navigation & Files",
    action: "Command Palette",
    description: "Search commands, files, and themes",
    keys: ["⌘K"],
  },
  {
    category: "Navigation & Files",
    action: "Quick Open File",
    description: "Jump to any file or open tab",
    keys: ["⌘P"],
  },
  {
    category: "Navigation & Files",
    action: "Search in Workspace",
    description: "Search text across workspace files",
    keys: ["⇧⌘F"],
  },
  {
    category: "Navigation & Files",
    action: "Open Workspace Folder",
    description: "Open or switch local folder",
    keys: ["⌘O"],
  },
  {
    category: "Navigation & Files",
    action: "Open Settings",
    description: "Open themes, editor, and AI settings",
    keys: ["⌘,"],
  },
  {
    category: "Navigation & Files",
    action: "Close Active Tab",
    description: "Close the current tab",
    keys: ["⌘W"],
  },
  {
    category: "Views & Layout",
    action: "Switch to Blueprint View",
    description: "Show section outline",
    keys: ["⌘1"],
  },
  {
    category: "Views & Layout",
    action: "Switch to Split View",
    description: "Show outline and draft side by side",
    keys: ["⌘2"],
  },
  {
    category: "Views & Layout",
    action: "Switch to Draft View",
    description: "Show Markdown editor",
    keys: ["⌘3"],
  },
  {
    category: "Views & Layout",
    action: "Toggle Left Sidebar",
    description: "Show or hide Explorer / Search",
    keys: ["⌘B"],
  },
  {
    category: "Views & Layout",
    action: "Toggle Chat Panel",
    description: "Show or hide Chat",
    keys: ["⌘J"],
  },
  {
    category: "Views & Layout",
    action: "Toggle Article History",
    description: "Open file history and diffs",
    keys: ["⌘H"],
  },
  {
    category: "Views & Layout",
    action: "Zen Focus Mode",
    description: "Hide sidebars for focus",
    keys: ["⇧⌘Z"],
  },
  {
    category: "Writing & AI",
    action: "Save Draft",
    description: "Save the current file to disk",
    keys: ["⌘S"],
  },
  {
    category: "Writing & AI",
    action: "Ask AI About Selection",
    description: "Send selected text to Chat",
    keys: ["⇧⌘L"],
  },
  {
    category: "Writing & AI",
    action: "Send Chat Message",
    description: "Send message in Chat",
    keys: ["⌘Enter"],
  },
]

const NAV_ITEMS: ReadonlyArray<{
  id: SettingsSection
  label: string
  subtitle: string
  icon: typeof Palette
}> = [
  {
    id: "appearance",
    label: "Appearance",
    subtitle: `${THEME_DEFINITIONS.length} themes, fonts, and width`,
    icon: Palette,
  },
  {
    id: "editor",
    label: "Editor & Workflow",
    subtitle: "Autosave, views, and checkpoints",
    icon: SlidersHorizontal,
  },
  {
    id: "ai",
    label: "AI & Providers",
    subtitle: "Providers, default model, and OpenCode",
    icon: Sparkles,
  },
  {
    id: "skills",
    label: "Skills",
    subtitle: "Installed and local writing skills",
    icon: BookOpen,
  },
  {
    id: "updates",
    label: "Updates",
    subtitle: "Version status and release downloads",
    icon: Download,
  },
  {
    id: "shortcuts",
    label: "Keyboard Shortcuts",
    subtitle: "Studio hotkeys",
    icon: Keyboard,
  },
  {
    id: "about",
    label: "About",
    subtitle: "Version, runtime, and project links",
    icon: Info,
  },
]

const ABOUT_LINKS = [
  {
    label: "GitHub Repository",
    detail: "github.com/entomb/loreloom",
    href: "https://github.com/entomb/loreloom",
    icon: Code2,
  },
  {
    label: "Releases",
    detail: "github.com/entomb/loreloom/releases",
    href: "https://github.com/entomb/loreloom/releases",
    icon: Tag,
  },
  {
    label: "Report an Issue",
    detail: "github.com/entomb/loreloom/issues",
    href: "https://github.com/entomb/loreloom/issues",
    icon: Bug,
  },
  {
    label: "MIT License",
    detail: "github.com/entomb/loreloom/blob/main/LICENSE",
    href: "https://github.com/entomb/loreloom/blob/main/LICENSE",
    icon: Scale,
  },
] as const

const FONT_OPTIONS: ReadonlyArray<{
  id: EditorFontFamily
  label: string
  sample: string
  sampleClass: string
  caption: string
}> = [
  {
    id: "serif",
    label: "Editorial Serif",
    sample: "Aa",
    sampleClass: "font-serif",
    caption: "Newsreader",
  },
  {
    id: "sans",
    label: "Clean Sans",
    sample: "Aa",
    sampleClass: "font-sans",
    caption: "Inter",
  },
  {
    id: "mono",
    label: "JetBrains Mono",
    sample: "Aa",
    sampleClass: "font-mono",
    caption: "Monospace",
  },
]

const PROSE_WIDTH_OPTIONS: ReadonlyArray<{ id: ProseWidth; label: string; detail: string }> = [
  { id: "narrow", label: "Narrow", detail: "64ch" },
  { id: "comfortable", label: "Comfortable", detail: "72ch" },
  { id: "wide", label: "Wide", detail: "88ch" },
  { id: "full", label: "Full", detail: "100%" },
]

const DENSITY_OPTIONS: ReadonlyArray<{ id: UiDensity; label: string; detail: string }> = [
  { id: "comfortable", label: "Comfortable", detail: "Standard spacing" },
  { id: "compact", label: "Compact", detail: "Tighter spacing" },
]

const AUTOSAVE_DELAY_OPTIONS: ReadonlyArray<{ value: AutosaveDelayMs; label: string }> = [
  { value: 800, label: "800ms" },
  { value: 1200, label: "1.2s" },
  { value: 3000, label: "3s" },
]

const DEFAULT_VIEW_OPTIONS: ReadonlyArray<{ id: DefaultCenterView; label: string }> = [
  { id: "blueprint", label: "Blueprint" },
  { id: "split", label: "Split" },
  { id: "draft", label: "Draft" },
]

const DIFF_LAYOUT_OPTIONS: ReadonlyArray<{ id: DefaultDiffLayout; label: string }> = [
  { id: "unified", label: "Unified" },
  { id: "split", label: "Split" },
]

function encodeModelKey(model: AgentModelRef): string {
  return `${model.providerID}::${model.modelID}`
}

function decodeModelKey(value: string): AgentModelRef | null {
  const idx = value.indexOf("::")
  if (idx === -1) {
    return null
  }
  const providerID = value.slice(0, idx)
  const modelID = value.slice(idx + 2)
  if (!providerID || !modelID) {
    return null
  }
  return { providerID, modelID }
}

function formatRuntimeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim().replace(/^opencode\s+/i, "")
  if (!trimmed) {
    return null
  }
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`
}

function formatVersionTag(version: string | null | undefined): string {
  const cleaned = version?.trim().replace(/^v/i, "") ?? ""
  return cleaned ? `v${cleaned}` : "v0.1.0"
}

function SwitchControl({
  checked,
  onCheckedChange,
  ariaLabel,
  disabled = false,
}: {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  ariaLabel: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
        checked ? "border-accent-warm bg-accent-warm" : "border-border-strong bg-muted",
        disabled && "pointer-events-none opacity-45"
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform",
          checked ? "translate-x-4" : "translate-x-0.5"
        )}
      />
    </button>
  )
}

function ToggleSwitch({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  label: string
  description: string
  disabled?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
      <div className="min-w-0">
        <div className="text-xs font-medium text-foreground">{label}</div>
        <p className="mt-0.5 text-[11px] leading-snug text-foreground-subtle/75">{description}</p>
      </div>
      <SwitchControl checked={checked} onCheckedChange={onCheckedChange} ariaLabel={label} disabled={disabled} />
    </div>
  )
}

function SettingsDisclosure({
  id,
  title,
  summary,
  open,
  onToggle,
  children,
}: {
  id: string
  title: string
  summary: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  const contentId = `settings-disclosure-${id}`
  return (
    <div className="overflow-hidden rounded-md border border-border bg-panel/35">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
              open && "rotate-90"
            )}
          />
          <span className="truncate text-xs font-medium text-foreground">{title}</span>
        </span>
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{summary}</span>
      </button>
      {open ? (
        <div id={contentId} className="border-t border-border/70 px-3.5 py-3">
          {children}
        </div>
      ) : null}
    </div>
  )
}

function ThemeCard({ theme, selected, onSelect }: { theme: ThemeDefinition; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        "group flex flex-col gap-2 rounded-lg border p-2 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected
          ? "border-accent-warm bg-accent-warm-soft/45 ring-1 ring-accent-warm/70"
          : "border-border bg-panel/50 hover:border-border-strong hover:bg-surface-hover/55"
      )}
    >
      {/* Live miniature 5-zone IDE window swatch (Titlebar, Rail, Panel, Tabs, Canvas + Card) */}
      <div
        aria-hidden="true"
        className="flex h-14 flex-col overflow-hidden rounded-md border"
        style={{
          backgroundColor: theme.swatches.bg,
          borderColor: theme.swatches.border,
        }}
      >
        {/* Zone 1: Titlebar */}
        <div
          className="flex h-3 shrink-0 items-center justify-between border-b px-1.5"
          style={{
            backgroundColor: theme.swatches.titlebar,
            borderColor: theme.swatches.border,
          }}
        >
          <div className="flex items-center gap-1">
            <span className="size-1 rounded-full" style={{ backgroundColor: theme.swatches.accent }} />
            <span className="h-1 w-7 rounded-full opacity-55" style={{ backgroundColor: theme.swatches.text }} />
          </div>
          <span className="h-1 w-4 rounded-full opacity-40" style={{ backgroundColor: theme.swatches.text }} />
        </div>

        {/* Zones 2–5: Activity Rail | Sidebar Panel | Tabs + Canvas */}
        <div className="flex min-h-0 flex-1">
          {/* Zone 2: Activity Rail */}
          <div
            className="flex w-2.5 shrink-0 flex-col items-center gap-1 border-r py-1"
            style={{
              backgroundColor: theme.swatches.rail,
              borderColor: theme.swatches.border,
            }}
          >
            <span className="h-2 w-0.5 rounded-full" style={{ backgroundColor: theme.swatches.accent }} />
            <span className="size-1 rounded-full opacity-35" style={{ backgroundColor: theme.swatches.text }} />
          </div>

          {/* Zone 3: Sidebar / Explorer Panel */}
          <div
            className="flex w-10 shrink-0 flex-col justify-center gap-1 border-r px-1.5 py-1"
            style={{
              backgroundColor: theme.swatches.panel,
              borderColor: theme.swatches.border,
            }}
          >
            <span className="h-1 w-5 rounded-full opacity-65" style={{ backgroundColor: theme.swatches.text }} />
            <span className="h-1 w-6 rounded-full opacity-35" style={{ backgroundColor: theme.swatches.text }} />
            <span className="h-1 w-4 rounded-full opacity-35" style={{ backgroundColor: theme.swatches.text }} />
          </div>

          {/* Zones 4 & 5: Tab Strip + Editor Canvas & Surface Card */}
          <div className="flex min-w-0 flex-1 flex-col">
            <div
              className="flex h-2.5 shrink-0 items-center gap-1 border-b px-1.5"
              style={{
                backgroundColor: theme.swatches.tabs,
                borderColor: theme.swatches.border,
              }}
            >
              <span className="h-1 w-6 rounded-full" style={{ backgroundColor: theme.swatches.accent }} />
              <span className="h-1 w-4 rounded-full opacity-30" style={{ backgroundColor: theme.swatches.text }} />
            </div>
            <div className="flex flex-1 items-center px-1.5 py-1">
              <div
                className="flex w-full items-center justify-between gap-1.5 rounded-[3px] border px-1.5 py-1"
                style={{
                  backgroundColor: theme.swatches.surface,
                  borderColor: theme.swatches.border,
                }}
              >
                <div className="flex flex-col gap-0.5">
                  <span className="h-1 w-10 rounded-full opacity-85" style={{ backgroundColor: theme.swatches.text }} />
                  <span className="h-1 w-7 rounded-full opacity-45" style={{ backgroundColor: theme.swatches.text }} />
                </div>
                <span className="h-2 w-4 shrink-0 rounded-[2px]" style={{ backgroundColor: theme.swatches.accent }} />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Theme Name, Source Tag, Mode Pill & Description */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-foreground">{theme.name}</span>
            {selected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
          </div>
          <p className="mt-0.5 line-clamp-1 text-[10px] text-muted-foreground">{theme.description}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span
            className={cn(
              "rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase",
              theme.mode === "dark"
                ? "border-border bg-background/60 text-muted-foreground"
                : "border-accent-warm/30 bg-accent-warm-soft text-accent-warm"
            )}
          >
            {theme.mode}
          </span>
          <span className="font-mono text-[9px] text-muted-foreground/80">
            {theme.source === "editorial" ? "Editorial" : "Shiki / VS Code"}
          </span>
        </div>
      </div>
    </button>
  )
}

/**
 * Production 2-column IDE Settings Dialog (`Cmd/Ctrl+,`) housing Theme Studio (Editorial + Shiki VS Code themes),
 * Typography & Editor workflow controls, OpenCode AI & MCP Provider diagnostics, and Keyboard Shortcuts.
 */
export function SettingsModal(props: SettingsModalProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        viewportClassName="items-center pt-4"
        className="flex h-[86vh] max-h-[760px] max-w-4xl flex-col p-0"
        aria-label="Studio Settings"
      >
        <DialogTitle className="sr-only">Loreloom Studio Settings</DialogTitle>
        <DialogDescription className="sr-only">
          Configure color themes, typography, editor behavior, OpenCode AI runtime providers, and keyboard shortcuts.
        </DialogDescription>

        {props.open ? <SettingsModalBody key={props.initialSection ?? "appearance"} {...props} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function SettingsModalBody({
  initialSection = "appearance",
  onOpenChange,
  settings,
  isSaving,
  error,
  globalSettingsPath,
  workspaceSettingsPath,
  hasWorkspaceOverrides,
  agentStatus,
  isLoadingAgentStatus,
  isReconnectingAgent,
  skillsController,
  updateController,
  appVersion,
  isElectron = false,
  runtimeHostLabel = null,
  onUpdateSettings,
  onResetSettings,
  onReconnectAgent,
  onClearError,
}: SettingsModalProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection)
  const [themeModeFilter, setThemeModeFilter] = useState<"all" | "dark" | "light">("all")
  const [themeSearch, setThemeSearch] = useState("")
  const [modelSearch, setModelSearch] = useState("")
  const [shortcutSearch, setShortcutSearch] = useState("")
  const [instructionsEdit, setInstructionsEdit] = useState<{ base: string; value: string } | null>(null)
  const [binaryEdit, setBinaryEdit] = useState<{ base: string; value: string } | null>(null)
  const [urlEdit, setUrlEdit] = useState<{ base: string; value: string } | null>(null)
  const [reconnectNote, setReconnectNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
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

  const filteredThemes = useMemo(() => {
    const needle = themeSearch.trim().toLowerCase()
    return THEME_DEFINITIONS.filter(themeDef => {
      if (themeModeFilter !== "all" && themeDef.mode !== themeModeFilter) {
        return false
      }
      if (!needle) {
        return true
      }
      const sourceLabel = themeDef.source === "editorial" ? "editorial loreloom" : "shiki vs code vscode"
      return (
        themeDef.name.toLowerCase().includes(needle) ||
        themeDef.id.toLowerCase().includes(needle) ||
        themeDef.description.toLowerCase().includes(needle) ||
        themeDef.mode.includes(needle) ||
        sourceLabel.includes(needle)
      )
    })
  }, [themeModeFilter, themeSearch])

  const filteredShortcuts = useMemo(() => {
    const needle = shortcutSearch.trim().toLowerCase()
    if (!needle) {
      return KEYBOARD_SHORTCUTS
    }
    return KEYBOARD_SHORTCUTS.filter(
      item =>
        item.action.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle) ||
        item.category.toLowerCase().includes(needle) ||
        item.keys.some(key => key.toLowerCase().includes(needle))
    )
  }, [shortcutSearch])

  const shortcutsByCategory = useMemo(() => {
    const grouped = new Map<string, ShortcutItem[]>()
    for (const item of filteredShortcuts) {
      const list = grouped.get(item.category) ?? []
      list.push(item)
      grouped.set(item.category, list)
    }
    return [...grouped.entries()]
  }, [filteredShortcuts])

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

  const handleToggleSkill = (skillId: string, enabled: boolean): void => {
    const existing = settings.agent.enabledSkillIds
    const nextEnabled = enabled
      ? existing.includes(skillId)
        ? existing
        : [...existing, skillId]
      : existing.filter(id => id !== skillId)
    void onUpdateSettings({ agent: { enabledSkillIds: nextEnabled } })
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

  const handleResetConfirmed = async (): Promise<void> => {
    setConfirmReset(false)
    await onResetSettings()
  }

  const activeNavMeta = NAV_ITEMS.find(item => item.id === section) ?? NAV_ITEMS[0]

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
  const runningVersionTag = formatVersionTag(updateController.updateInfo?.currentVersion ?? appVersion)
  const latestVersionTag = updateController.updateInfo?.latest?.version
    ? formatVersionTag(updateController.updateInfo.latest.version)
    : null
  const runtimeModeLabel = isElectron ? "Desktop" : "Web"
  const mcpToolCount = agentStatus?.mcpToolCount ?? 6
  const mcpStatusLabel = isLoadingAgentStatus ? "checking" : (agentStatus?.mcpStatus ?? "unavailable")
  const advancedSummary = `MCP · ${mcpToolCount} tools · ${mcpStatusLabel}`
  const instructionsSummary = settings.agent.customSystemInstructions.trim().length > 0 ? "Active" : "Not set"
  const pinnedSummary = `${visiblePinnedModels.length} pinned`

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left Navigation Column */}
      <aside className="flex w-52 shrink-0 flex-col justify-between border-r border-border bg-panel/80 p-3 select-none">
        <div>
          <div className="mb-3 flex items-center gap-2 px-2 py-1">
            <img src="/logo.png" alt="" aria-hidden="true" className="size-5 shrink-0 rounded-full" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-foreground">Studio Settings</div>
              <div className="font-mono text-[10px] text-foreground-subtle/70">⌘, to toggle</div>
            </div>
          </div>

          <nav aria-label="Settings sections" className="space-y-1">
            {NAV_ITEMS.map(item => {
              const Icon = item.icon
              const isActive = section === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "relative flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    isActive
                      ? "bg-surface font-medium text-foreground shadow-2xs"
                      : "text-muted-foreground hover:bg-surface-hover/70 hover:text-foreground"
                  )}
                >
                  {isActive ? (
                    <span
                      aria-hidden="true"
                      className="absolute inset-y-1.5 left-0 w-[2px] rounded-r-full bg-accent-warm"
                    />
                  ) : null}
                  <Icon className={cn("size-3.5 shrink-0", isActive && "text-accent-warm")} />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.id === "skills" && settings.agent.enabledSkillIds.length > 0 ? (
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {settings.agent.enabledSkillIds.length}
                    </span>
                  ) : null}
                  {item.id === "updates" && updateController.hasAvailableUpdate ? (
                    <span aria-label="Update available" className="size-1.5 shrink-0 rounded-full bg-accent-warm" />
                  ) : null}
                </button>
              )
            })}
          </nav>
        </div>

        <div className="space-y-1.5 border-t border-border/80 pt-3 px-1.5">
          <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
            <span className="font-mono uppercase tracking-[0.06em]">Storage</span>
            {hasWorkspaceOverrides ? (
              <Badge variant="warm" className="px-1.5 py-0 font-mono text-[9px]">
                Workspace override
              </Badge>
            ) : null}
          </div>
          {globalSettingsPath ? (
            <p title={globalSettingsPath} className="truncate font-mono text-[10px] text-muted-foreground/85">
              {globalSettingsPath}
            </p>
          ) : null}
          {workspaceSettingsPath && hasWorkspaceOverrides ? (
            <p title={workspaceSettingsPath} className="truncate font-mono text-[10px] text-accent-warm/90">
              {workspaceSettingsPath}
            </p>
          ) : null}
        </div>
      </aside>

      {/* Right Scrollable Settings Content */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
        {/* Section Header */}
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">{activeNavMeta?.label}</h2>
            <p className="text-[11px] text-foreground-subtle/75">{activeNavMeta?.subtitle}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {isSaving ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                <Loader2 className="size-3 animate-spin" />
                <span>Saving...</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-status-ok">
                <Check className="size-3" />
                <span>Synced</span>
              </span>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="Close settings" onClick={() => onOpenChange(false)}>
              <X className="size-4" />
            </Button>
          </div>
        </header>

        {error ? (
          <div
            role="alert"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-status-error/30 bg-status-error/10 px-5 py-2 text-xs text-status-error"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="size-3.5 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
            <button
              type="button"
              aria-label="Dismiss settings error"
              onClick={onClearError}
              className="shrink-0 rounded p-0.5 hover:bg-status-error/15"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {section === "appearance" ? (
            <div className="space-y-6">
              {/* Curated Editorial + Shiki VS Code Themes Gallery */}
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-foreground">Color Theme</h3>
                    <p className="text-[11px] text-foreground-subtle/75">Click a theme to apply.</p>
                  </div>
                  <Badge variant="muted" className="shrink-0 font-mono text-[10px]">
                    {filteredThemes.length === THEME_DEFINITIONS.length
                      ? `${THEME_DEFINITIONS.length} themes`
                      : `${filteredThemes.length} / ${THEME_DEFINITIONS.length}`}
                  </Badge>
                </div>

                {/* Filter Tabs (All / Dark / Light) + Lightweight Search */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    role="tablist"
                    aria-label="Filter themes by appearance mode"
                    className="inline-flex items-center gap-0.5 rounded-md border border-border bg-panel p-0.5"
                  >
                    {(
                      [
                        { id: "all", label: "All", count: THEME_DEFINITIONS.length },
                        { id: "dark", label: "Dark", count: DARK_THEMES.length },
                        { id: "light", label: "Light", count: LIGHT_THEMES.length },
                      ] as const
                    ).map(tab => {
                      const active = themeModeFilter === tab.id
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setThemeModeFilter(tab.id)}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-xs px-2 py-1 text-[11px] font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                            active
                              ? "bg-surface text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          <span>{tab.label}</span>
                          <span className="font-mono text-[10px] opacity-70">{tab.count}</span>
                        </button>
                      )
                    })}
                  </div>

                  <div className="relative min-w-44 flex-1 sm:max-w-60">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      value={themeSearch}
                      onChange={event => setThemeSearch(event.target.value)}
                      placeholder="Search themes..."
                      aria-label="Search color themes"
                      className="h-7 w-full rounded-md border border-border bg-panel/70 pr-7 pl-7.5 text-xs text-foreground placeholder:text-foreground-subtle/50 focus:border-accent-warm/70 focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                    {themeSearch ? (
                      <button
                        type="button"
                        aria-label="Clear theme search"
                        onClick={() => setThemeSearch("")}
                        className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    ) : null}
                  </div>
                </div>

                {filteredThemes.length > 0 ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {filteredThemes.map(themeDef => (
                      <ThemeCard
                        key={themeDef.id}
                        theme={themeDef}
                        selected={settings.theme === themeDef.id}
                        onSelect={() => void onUpdateSettings({ theme: themeDef.id })}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-panel/30 py-8 text-center">
                    <p className="text-xs text-foreground-subtle/70">No themes match &ldquo;{themeSearch}&rdquo;.</p>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        setThemeModeFilter("all")
                        setThemeSearch("")
                      }}
                    >
                      Reset filters
                    </Button>
                  </div>
                )}
              </section>

              {/* Editor Typography */}
              <section className="space-y-3 border-t border-border/80 pt-5">
                <h3 className="text-xs font-semibold text-foreground">Typography & Reading Canvas</h3>

                <div className="grid grid-cols-3 gap-2">
                  {FONT_OPTIONS.map(font => {
                    const selected = settings.editor.fontFamily === font.id
                    return (
                      <button
                        key={font.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => void onUpdateSettings({ editor: { fontFamily: font.id } })}
                        className={cn(
                          "flex flex-col items-start gap-1 rounded-md border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          selected
                            ? "border-accent-warm bg-accent-warm-soft/60 text-foreground"
                            : "border-border bg-panel/45 text-muted-foreground hover:border-border-strong hover:text-foreground"
                        )}
                      >
                        <span className={cn("text-lg leading-none text-foreground", font.sampleClass)}>
                          {font.sample}
                        </span>
                        <span className="mt-1 text-xs font-medium text-foreground">{font.label}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">{font.caption}</span>
                      </button>
                    )
                  })}
                </div>

                {/* Font Size Slider + Stepper */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
                  <div>
                    <div className="text-xs font-medium text-foreground">Editor Font Size</div>
                    <p className="text-[11px] text-foreground-subtle/75">Draft editor size (14px–20px).</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="icon-sm"
                      aria-label="Decrease font size"
                      disabled={settings.editor.fontSize <= 14}
                      onClick={() =>
                        void onUpdateSettings({ editor: { fontSize: Math.max(14, settings.editor.fontSize - 1) } })
                      }
                    >
                      <Minus className="size-3" />
                    </Button>
                    <input
                      type="range"
                      min={14}
                      max={20}
                      step={1}
                      aria-label="Editor font size"
                      value={settings.editor.fontSize}
                      onChange={event => void onUpdateSettings({ editor: { fontSize: Number(event.target.value) } })}
                      className="w-28 accent-accent-warm cursor-pointer"
                    />
                    <Button
                      variant="outline"
                      size="icon-sm"
                      aria-label="Increase font size"
                      disabled={settings.editor.fontSize >= 20}
                      onClick={() =>
                        void onUpdateSettings({ editor: { fontSize: Math.min(20, settings.editor.fontSize + 1) } })
                      }
                    >
                      <Plus className="size-3" />
                    </Button>
                    <span className="w-10 text-right font-mono text-xs font-medium text-foreground">
                      {settings.editor.fontSize}px
                    </span>
                  </div>
                </div>

                {/* Prose Width Segmented Control */}
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-foreground">Prose Column Width</div>
                  <div className="grid grid-cols-4 gap-1.5 rounded-md border border-border bg-panel p-1">
                    {PROSE_WIDTH_OPTIONS.map(option => {
                      const selected = settings.editor.proseWidth === option.id
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => void onUpdateSettings({ editor: { proseWidth: option.id } })}
                          className={cn(
                            "flex flex-col items-center rounded-sm px-2 py-1.5 text-center transition-colors",
                            selected
                              ? "bg-surface text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          <span className="text-xs font-medium">{option.label}</span>
                          <span className="font-mono text-[10px] text-muted-foreground">{option.detail}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* UI Density */}
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-foreground">UI Density</div>
                  <div className="grid grid-cols-2 gap-1.5 rounded-md border border-border bg-panel p-1">
                    {DENSITY_OPTIONS.map(option => {
                      const selected = settings.editor.uiDensity === option.id
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => void onUpdateSettings({ editor: { uiDensity: option.id } })}
                          className={cn(
                            "flex flex-col items-start rounded-sm px-3 py-1.5 text-left transition-colors",
                            selected
                              ? "bg-surface text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          <span className="text-xs font-medium">{option.label}</span>
                          <span className="text-[10px] text-muted-foreground">{option.detail}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* Source Mode Line Numbers */}
                <ToggleSwitch
                  checked={settings.editor.showSourceLineNumbers}
                  onCheckedChange={next => void onUpdateSettings({ editor: { showSourceLineNumbers: next } })}
                  label="Show Source Mode Line Numbers"
                  description="Show line numbers in Source mode."
                />
              </section>
            </div>
          ) : null}

          {section === "editor" ? (
            <div className="space-y-5">
              <section className="space-y-3">
                <h3 className="text-xs font-semibold text-foreground">Saving & Version Checkpoints</h3>

                <ToggleSwitch
                  checked={settings.editor.autosaveEnabled}
                  onCheckedChange={next => void onUpdateSettings({ editor: { autosaveEnabled: next } })}
                  label="Autosave"
                  description="Save edits automatically after you pause typing."
                />

                <div
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5 transition-opacity",
                    !settings.editor.autosaveEnabled && "opacity-50"
                  )}
                >
                  <div>
                    <div className="text-xs font-medium text-foreground">Autosave Delay</div>
                    <p className="text-[11px] text-foreground-subtle/75">Wait time before saving.</p>
                  </div>
                  <div className="flex items-center gap-1 rounded-md border border-border bg-panel p-0.5">
                    {AUTOSAVE_DELAY_OPTIONS.map(option => {
                      const selected = settings.editor.autosaveDelayMs === option.value
                      return (
                        <button
                          key={option.value}
                          type="button"
                          disabled={!settings.editor.autosaveEnabled}
                          aria-pressed={selected}
                          onClick={() => void onUpdateSettings({ editor: { autosaveDelayMs: option.value } })}
                          className={cn(
                            "rounded-sm px-2.5 py-1 font-mono text-[11px] font-medium transition-colors",
                            selected
                              ? "bg-surface text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {option.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <ToggleSwitch
                  checked={settings.editor.autoCheckpointOnSave}
                  onCheckedChange={next => void onUpdateSettings({ editor: { autoCheckpointOnSave: next } })}
                  label="Auto-Checkpoint on Manual Save"
                  description="Save a history snapshot on manual save (⌘S)."
                />
              </section>

              <section className="space-y-3 border-t border-border/80 pt-5">
                <h3 className="text-xs font-semibold text-foreground">Default Workspace Layout</h3>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
                  <div>
                    <div className="text-xs font-medium text-foreground">Default Center View</div>
                    <p className="text-[11px] text-foreground-subtle/75">
                      View shown on startup (switch with ⌘1, ⌘2, ⌘3).
                    </p>
                  </div>
                  <div className="flex items-center gap-1 rounded-md border border-border bg-panel p-0.5">
                    {DEFAULT_VIEW_OPTIONS.map(option => {
                      const selected = settings.editor.defaultView === option.id
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => void onUpdateSettings({ editor: { defaultView: option.id } })}
                          className={cn(
                            "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                            selected
                              ? "bg-surface text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {option.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
                  <div>
                    <div className="text-xs font-medium text-foreground">Default Diff Review Layout</div>
                    <p className="text-[11px] text-foreground-subtle/75">Default layout for pending diffs.</p>
                  </div>
                  <div className="flex items-center gap-1 rounded-md border border-border bg-panel p-0.5">
                    {DIFF_LAYOUT_OPTIONS.map(option => {
                      const selected = settings.editor.defaultDiffLayout === option.id
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => void onUpdateSettings({ editor: { defaultDiffLayout: option.id } })}
                          className={cn(
                            "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
                            selected
                              ? "bg-surface text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {option.label}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </section>
            </div>
          ) : null}

          {section === "ai" ? (
            <div className="space-y-5">
              {/* Quiet OpenCode Runtime Status Strip */}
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

              {/* Providers List (Open by Default) */}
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
                          <SwitchControl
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

              {/* Default Model Row */}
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

              {/* Optional models.dev Catalog Metadata Toggle */}
              <section>
                <ToggleSwitch
                  checked={settings.agent.enrichModelsFromCatalog}
                  disabled={isSaving}
                  onCheckedChange={next => void onUpdateSettings({ agent: { enrichModelsFromCatalog: next } })}
                  label="Fetch model metadata from models.dev"
                  description="Off by default. Enriches the model picker with release dates, pricing, and context limits."
                />
              </section>

              {/* Collapsible Secondary Disclosures (Closed by Default) */}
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
                          const match = enabledModels.find(
                            m => m.providerID === ref.providerID && m.modelID === ref.modelID
                          )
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
          ) : null}

          {section === "skills" ? (
            <SkillsSettingsSection
              skillsController={skillsController}
              enabledSkillIds={settings.agent.enabledSkillIds}
              isSavingSettings={isSaving}
              onToggleSkill={handleToggleSkill}
            />
          ) : null}

          {section === "updates" ? (
            <UpdatesSettingsSection
              updateSettings={settings.updates}
              updateController={updateController}
              currentVersion={appVersion}
              isSavingSettings={isSaving}
              onUpdateSettings={onUpdateSettings}
            />
          ) : null}

          {section === "shortcuts" ? (
            <div className="space-y-4">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={shortcutSearch}
                  onChange={event => setShortcutSearch(event.target.value)}
                  placeholder="Filter shortcuts..."
                  aria-label="Filter keyboard shortcuts"
                  className="h-8 w-full rounded-md border border-border bg-background pr-3 pl-8 text-xs text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring"
                />
              </div>

              {shortcutsByCategory.length === 0 ? (
                <div className="py-10 text-center text-xs text-foreground-subtle/70">
                  No shortcuts match &ldquo;{shortcutSearch}&rdquo;.
                </div>
              ) : (
                <div className="space-y-4">
                  {shortcutsByCategory.map(([category, items]) => (
                    <section key={category} className="space-y-1.5">
                      <h3 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        {category}
                      </h3>
                      <div className="divide-y divide-border/60 rounded-md border border-border bg-panel/45">
                        {items.map(item => (
                          <div
                            key={`${category}-${item.action}`}
                            className="flex items-center justify-between gap-3 px-3.5 py-2"
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-foreground">{item.action}</div>
                              <div className="text-[11px] text-foreground-subtle/75">{item.description}</div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {item.keys.map(key => (
                                <kbd
                                  key={key}
                                  className="rounded border border-border-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground shadow-2xs"
                                >
                                  {key}
                                </kbd>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )}

              <p className="text-[11px] text-foreground-subtle/70">
                On Windows and Linux, use{" "}
                <kbd className="rounded border border-border bg-muted px-1 font-mono text-[10px]">Ctrl</kbd> in place of{" "}
                <kbd className="rounded border border-border bg-muted px-1 font-mono text-[10px]">⌘</kbd>.
              </p>
            </div>
          ) : null}

          {section === "about" ? (
            <div className="space-y-5">
              {/* Brand, version badge, update shortcut, and Check for updates action */}
              <div className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-border bg-panel/45 p-4">
                <div className="flex min-w-0 items-start gap-3.5">
                  <img
                    src="/logo.png"
                    alt="Loreloom"
                    className="size-12 shrink-0 rounded-full border border-border/70"
                  />
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold tracking-tight text-foreground">Loreloom</h3>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {runningVersionTag}
                      </Badge>
                      {updateController.hasAvailableUpdate && latestVersionTag ? (
                        <button
                          type="button"
                          onClick={() => setSection("updates")}
                          className="inline-flex items-center gap-1 rounded border border-accent-warm/35 bg-accent-warm-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent-warm transition-colors hover:border-accent-warm/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <Download className="size-2.5 shrink-0" />
                          <span>{latestVersionTag} available</span>
                        </button>
                      ) : null}
                    </div>
                    <p className="text-xs leading-relaxed text-foreground-subtle/75">
                      Local-first AI writing studio for plain Markdown folders.
                    </p>
                  </div>
                </div>

                <Button variant="outline" size="xs" onClick={() => setSection("updates")} className="shrink-0">
                  <Download className="size-3" />
                  <span>Check for updates</span>
                </Button>
              </div>

              {/* Runtime Summary */}
              <section className="space-y-1.5">
                <h3 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  Runtime
                </h3>
                <div className="divide-y divide-border/60 rounded-md border border-border bg-panel/45 text-xs">
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2">
                    <span className="text-muted-foreground">Version</span>
                    <span className="font-mono text-foreground">{runningVersionTag}</span>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2">
                    <span className="text-muted-foreground">Mode</span>
                    <span className="font-medium text-foreground">{runtimeModeLabel}</span>
                  </div>
                  {runtimeHostLabel ? (
                    <div className="flex items-center justify-between gap-3 px-3.5 py-2">
                      <span className="text-muted-foreground">Host</span>
                      <span className="font-mono text-foreground">{runtimeHostLabel}</span>
                    </div>
                  ) : null}
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2">
                    <span className="text-muted-foreground">License</span>
                    <span className="font-mono text-foreground">MIT</span>
                  </div>
                </div>
              </section>

              {/* External Links */}
              <section className="space-y-1.5">
                <h3 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  Links
                </h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {ABOUT_LINKS.map(link => {
                    const Icon = link.icon
                    return (
                      <a
                        key={link.href}
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="group flex items-center justify-between gap-2.5 rounded-md border border-border bg-panel/45 px-3.5 py-2.5 text-xs transition-colors hover:border-border-strong hover:bg-surface-hover/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <Icon className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-accent-warm" />
                          <span className="min-w-0">
                            <span className="block truncate font-medium text-foreground">{link.label}</span>
                            <span className="block truncate font-mono text-[10px] text-foreground-subtle/65">
                              {link.detail}
                            </span>
                          </span>
                        </span>
                        <ExternalLink className="size-3.5 shrink-0 text-foreground-subtle/60 transition-colors group-hover:text-foreground-subtle" />
                      </a>
                    )
                  })}
                </div>
              </section>
            </div>
          ) : null}
        </div>

        {/* Footer Bar */}
        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-panel/70 px-5 py-2.5">
          <div className="flex items-center gap-2">
            {confirmReset ? (
              <>
                <span className="text-[11px] text-status-warn">Reset all settings to defaults?</span>
                <Button variant="destructive" size="xs" disabled={isSaving} onClick={() => void handleResetConfirmed()}>
                  Confirm Reset
                </Button>
                <Button variant="ghost" size="xs" onClick={() => setConfirmReset(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                disabled={isSaving}
                onClick={() => setConfirmReset(true)}
                className="text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="size-3" />
                <span>Reset to Defaults</span>
              </Button>
            )}
          </div>

          <Button variant="default" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </footer>
      </div>
    </div>
  )
}
