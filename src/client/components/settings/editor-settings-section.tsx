import type {
  AutosaveDelayMs,
  DefaultCenterView,
  DefaultDiffLayout,
  DiffReviewDisplay,
  StudioSettings,
  StudioSettingsPatch,
} from "@shared/domain-types"
import { ToggleSwitch } from "@/components/settings/settings-primitives"
import { cn } from "@/lib/utils"

const AUTOSAVE_DELAY_OPTIONS: ReadonlyArray<{ value: AutosaveDelayMs; label: string }> = [
  { value: 800, label: "800ms" },
  { value: 1200, label: "1.2s" },
  { value: 3000, label: "3s" },
]

const DEFAULT_VIEW_OPTIONS: ReadonlyArray<{ id: DefaultCenterView; label: string }> = [
  { id: "blueprint", label: "Blueprint" },
  { id: "split", label: "Split" },
  { id: "draft", label: "Document" },
]

const DIFF_LAYOUT_OPTIONS: ReadonlyArray<{ id: DefaultDiffLayout; label: string }> = [
  { id: "unified", label: "Unified" },
  { id: "split", label: "Split" },
]

const DIFF_DISPLAY_OPTIONS: ReadonlyArray<{ id: DiffReviewDisplay; label: string }> = [
  { id: "drawer", label: "Side Drawer" },
  { id: "bottom", label: "Bottom" },
  { id: "modal", label: "Modal" },
]

export interface EditorSettingsSectionProps {
  settings: StudioSettings
  onUpdateSettings: (patch: StudioSettingsPatch) => Promise<unknown>
}

/** Settings → Editor & Workflow tab for autosave, checkpoints, and default workspace layout preferences. */
export function EditorSettingsSection({ settings, onUpdateSettings }: EditorSettingsSectionProps) {
  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-foreground">Saving & Version Checkpoints</h3>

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
            <div className="text-sm font-medium text-foreground">Autosave Delay</div>
            <p className="text-xs text-foreground-subtle/75">Wait time before saving.</p>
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
                    "rounded-sm px-2.5 py-1 font-mono text-xs font-medium transition-colors",
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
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
        <h3 className="text-sm font-semibold text-foreground">Default Workspace Layout</h3>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
          <div>
            <div className="text-sm font-medium text-foreground">Default Center View</div>
            <p className="text-xs text-foreground-subtle/75">View shown on startup (switch with ⌘1, ⌘2, ⌘3).</p>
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
                    "rounded-sm px-2.5 py-1 text-sm font-medium transition-colors",
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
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
            <div className="text-sm font-medium text-foreground">Diff Review Display</div>
            <p className="text-xs text-foreground-subtle/75">
              Where pending AI edit diffs open when expanded from the review bar.
            </p>
          </div>
          <div className="flex items-center gap-1 rounded-md border border-border bg-panel p-0.5">
            {DIFF_DISPLAY_OPTIONS.map(option => {
              const selected = settings.editor.diffReviewDisplay === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => void onUpdateSettings({ editor: { diffReviewDisplay: option.id } })}
                  className={cn(
                    "rounded-sm px-2.5 py-1 text-sm font-medium transition-colors",
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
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
            <div className="text-sm font-medium text-foreground">Default Diff Review Layout</div>
            <p className="text-xs text-foreground-subtle/75">Default layout for pending diffs.</p>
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
                    "rounded-sm px-2.5 py-1 text-sm font-medium transition-colors",
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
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
  )
}
