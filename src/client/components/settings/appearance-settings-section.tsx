import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check, Minus, Plus, RotateCcw, Search, X } from "lucide-react"
import type {
  EditorContentFontSize,
  EditorFontFamily,
  EditorMonoFontFamily,
  ProseWidth,
  StudioSettings,
  StudioSettingsPatch,
  UiFontFamily,
  UiScale,
} from "@shared/domain-types"
import {
  DEFAULT_UI_SCALE,
  EDITOR_FONT_SIZE_PRESETS,
  EDITOR_MONO_FONT_CSS,
  MAX_UI_SCALE,
  MIN_UI_SCALE,
  normalizeUiScale,
  resolveContentFontSizePreset,
  stepUiScale,
  UI_FONT_CSS,
  UI_SCALE_STEPS,
} from "@shared/settings-schema"
import { ToggleSwitch } from "@/components/settings/settings-primitives"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ThemeDefinition } from "@/lib/themes/themes"
import { DARK_THEMES, LIGHT_THEMES, THEME_DEFINITIONS } from "@/lib/themes/themes"
import { cn } from "@/lib/utils"

const SCALE_SLIDER_DEBOUNCE_MS = 180

const UI_FONT_OPTIONS: ReadonlyArray<{
  id: UiFontFamily
  label: string
  sample: string
  caption: string
}> = [
  { id: "inter", label: "Inter", sample: "Aa", caption: "Bundled sans" },
  { id: "system", label: "System UI", sample: "Aa", caption: "OS default" },
  { id: "mono", label: "Monospace", sample: "Aa", caption: "Uses mono font" },
]

const MARKDOWN_FONT_OPTIONS: ReadonlyArray<{
  id: EditorFontFamily
  label: string
  sample: string
  sampleClass: string
  caption: string
}> = [
  { id: "serif", label: "Editorial Serif", sample: "Aa", sampleClass: "font-serif", caption: "Newsreader" },
  { id: "sans", label: "Clean Sans", sample: "Aa", sampleClass: "font-sans", caption: "Inter" },
  { id: "mono", label: "Monospace", sample: "Aa", sampleClass: "font-mono", caption: "Uses mono font" },
]

const MONO_FONT_OPTIONS: ReadonlyArray<{
  id: EditorMonoFontFamily
  label: string
  sample: string
  caption: string
}> = [
  { id: "jetbrains", label: "JetBrains Mono", sample: "{}", caption: "Bundled" },
  { id: "system", label: "System Mono", sample: "{}", caption: "OS default" },
  { id: "typewriter", label: "Typewriter", sample: "{}", caption: "Courier" },
]

const CONTENT_SIZE_OPTIONS: ReadonlyArray<{
  id: EditorContentFontSize
  label: string
  detail: string
  fontSize: number
}> = [
  { id: "small", label: "Small", detail: "14px · 12px mono", fontSize: EDITOR_FONT_SIZE_PRESETS.small },
  { id: "medium", label: "Medium", detail: "16px · 14px mono", fontSize: EDITOR_FONT_SIZE_PRESETS.medium },
  { id: "large", label: "Large", detail: "18px · 16px mono", fontSize: EDITOR_FONT_SIZE_PRESETS.large },
]

const EDITOR_WIDTH_OPTIONS: ReadonlyArray<{ id: ProseWidth; label: string; detail: string }> = [
  { id: "comfortable", label: "Comfortable", detail: "Centered reading column (72ch)" },
  { id: "full", label: "Full", detail: "Edge-to-edge (100%)" },
]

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
      {/* Live miniature 5-zone IDE window swatch */}
      <div
        aria-hidden="true"
        className="flex h-14 flex-col overflow-hidden rounded-md border"
        style={{ backgroundColor: theme.swatches.bg, borderColor: theme.swatches.border }}
      >
        <div
          className="flex h-3 shrink-0 items-center justify-between border-b px-1.5"
          style={{ backgroundColor: theme.swatches.titlebar, borderColor: theme.swatches.border }}
        >
          <div className="flex items-center gap-1">
            <span className="size-1 rounded-full" style={{ backgroundColor: theme.swatches.accent }} />
            <span className="h-1 w-7 rounded-full opacity-55" style={{ backgroundColor: theme.swatches.text }} />
          </div>
          <span className="h-1 w-4 rounded-full opacity-40" style={{ backgroundColor: theme.swatches.text }} />
        </div>

        <div className="flex min-h-0 flex-1">
          <div
            className="flex w-2.5 shrink-0 flex-col items-center gap-1 border-r py-1"
            style={{ backgroundColor: theme.swatches.rail, borderColor: theme.swatches.border }}
          >
            <span className="h-2 w-0.5 rounded-full" style={{ backgroundColor: theme.swatches.accent }} />
            <span className="size-1 rounded-full opacity-35" style={{ backgroundColor: theme.swatches.text }} />
          </div>

          <div
            className="flex w-10 shrink-0 flex-col justify-center gap-1 border-r px-1.5 py-1"
            style={{ backgroundColor: theme.swatches.panel, borderColor: theme.swatches.border }}
          >
            <span className="h-1 w-5 rounded-full opacity-65" style={{ backgroundColor: theme.swatches.text }} />
            <span className="h-1 w-6 rounded-full opacity-35" style={{ backgroundColor: theme.swatches.text }} />
            <span className="h-1 w-4 rounded-full opacity-35" style={{ backgroundColor: theme.swatches.text }} />
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            <div
              className="flex h-2.5 shrink-0 items-center gap-1 border-b px-1.5"
              style={{ backgroundColor: theme.swatches.tabs, borderColor: theme.swatches.border }}
            >
              <span className="h-1 w-6 rounded-full" style={{ backgroundColor: theme.swatches.accent }} />
              <span className="h-1 w-4 rounded-full opacity-30" style={{ backgroundColor: theme.swatches.text }} />
            </div>
            <div className="flex flex-1 items-center px-1.5 py-1">
              <div
                className="flex w-full items-center justify-between gap-1.5 rounded-[3px] border px-1.5 py-1"
                style={{ backgroundColor: theme.swatches.surface, borderColor: theme.swatches.border }}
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

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-foreground">{theme.name}</span>
            {selected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
          </div>
          <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{theme.description}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span
            className={cn(
              "rounded border px-1.5 py-0.5 font-mono text-xs uppercase",
              theme.mode === "dark"
                ? "border-border bg-background/60 text-muted-foreground"
                : "border-accent-warm/30 bg-accent-warm-soft text-accent-warm"
            )}
          >
            {theme.mode}
          </span>
          <span className="font-mono text-xs text-muted-foreground/80">
            {theme.source === "editorial" ? "Editorial" : "Shiki / VS Code"}
          </span>
        </div>
      </div>
    </button>
  )
}

export interface AppearanceSettingsSectionProps {
  settings: StudioSettings
  onUpdateSettings: (patch: StudioSettingsPatch) => Promise<unknown>
}

/** Settings → Appearance tab covering Theme Studio, interface scale, UI density, and inner IDE content typography. */
export function AppearanceSettingsSection({ settings, onUpdateSettings }: AppearanceSettingsSectionProps) {
  const [themeModeFilter, setThemeModeFilter] = useState<"all" | "dark" | "light">("all")
  const [themeSearch, setThemeSearch] = useState("")
  const [pendingUiScale, setPendingUiScale] = useState<{ base: UiScale; value: UiScale } | null>(null)
  const scaleTimerRef = useRef<number | null>(null)
  const committedScale = normalizeUiScale(settings.editor.uiScale)
  const lastCommittedScaleRef = useRef<UiScale>(committedScale)

  useEffect(() => {
    lastCommittedScaleRef.current = committedScale
  }, [committedScale])

  useEffect(
    () => () => {
      if (scaleTimerRef.current !== null) {
        window.clearTimeout(scaleTimerRef.current)
      }
    },
    []
  )

  const displayedUiScale =
    pendingUiScale && pendingUiScale.base === committedScale ? pendingUiScale.value : committedScale
  const displayedScaleIndex = Math.max(0, UI_SCALE_STEPS.indexOf(displayedUiScale))
  const activeContentSize = resolveContentFontSizePreset(settings.editor.fontSize)

  const commitUiScale = useCallback(
    (nextScale: UiScale): void => {
      if (scaleTimerRef.current !== null) {
        window.clearTimeout(scaleTimerRef.current)
        scaleTimerRef.current = null
      }
      setPendingUiScale(null)
      if (nextScale === lastCommittedScaleRef.current) {
        return
      }
      lastCommittedScaleRef.current = nextScale
      void onUpdateSettings({ editor: { uiScale: nextScale } })
    },
    [onUpdateSettings]
  )

  const handleScaleSliderChange = (nextIndex: number): void => {
    const nextScale = UI_SCALE_STEPS[nextIndex] ?? DEFAULT_UI_SCALE
    setPendingUiScale({ base: committedScale, value: nextScale })
    if (scaleTimerRef.current !== null) {
      window.clearTimeout(scaleTimerRef.current)
    }
    // Debounce range slider drag ticks so PUT /api/settings fires once after dragging settles.
    scaleTimerRef.current = window.setTimeout(() => {
      scaleTimerRef.current = null
      commitUiScale(nextScale)
    }, SCALE_SLIDER_DEBOUNCE_MS)
  }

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

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-foreground">Interface Scale & UI Font</h3>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
          <div>
            <div className="text-sm font-medium text-foreground">Interface Scale</div>
            <p className="text-xs text-foreground-subtle/75">
              Zoom the entire studio (50%–200%). Also controlled with ⌘+, ⌘-, and ⌘0.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Decrease interface scale"
              disabled={displayedUiScale <= MIN_UI_SCALE}
              onClick={() => commitUiScale(stepUiScale(displayedUiScale, -1))}
            >
              <Minus className="size-3" />
            </Button>
            <input
              type="range"
              min={0}
              max={UI_SCALE_STEPS.length - 1}
              step={1}
              aria-label="Interface scale"
              aria-valuetext={`${displayedUiScale}%`}
              value={displayedScaleIndex}
              onChange={event => handleScaleSliderChange(Number(event.target.value))}
              onPointerUp={() => commitUiScale(displayedUiScale)}
              onKeyUp={() => commitUiScale(displayedUiScale)}
              className="w-28 cursor-pointer accent-accent-warm"
            />
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Increase interface scale"
              disabled={displayedUiScale >= MAX_UI_SCALE}
              onClick={() => commitUiScale(stepUiScale(displayedUiScale, 1))}
            >
              <Plus className="size-3" />
            </Button>
            <span className="w-11 text-right font-mono text-sm font-medium tabular-nums text-foreground">
              {displayedUiScale}%
            </span>
            {displayedUiScale !== DEFAULT_UI_SCALE ? (
              <Button
                variant="ghost"
                size="xs"
                aria-label="Reset interface scale"
                onClick={() => commitUiScale(DEFAULT_UI_SCALE)}
                className="text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="size-3" />
                <span>Reset</span>
              </Button>
            ) : null}
          </div>
        </div>

        <div className="space-y-1.5">
          <div>
            <div className="text-sm font-medium text-foreground">UI Font</div>
            <p className="text-xs text-foreground-subtle/75">Font for menus, buttons, panels, and chat messages.</p>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {UI_FONT_OPTIONS.map(font => {
              const selected = settings.editor.uiFontFamily === font.id
              return (
                <button
                  key={font.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => void onUpdateSettings({ editor: { uiFontFamily: font.id } })}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-md border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    selected
                      ? "border-accent-warm bg-accent-warm-soft/60 text-foreground"
                      : "border-border bg-panel/45 text-muted-foreground hover:border-border-strong hover:text-foreground"
                  )}
                >
                  <span
                    className="text-xl leading-none text-foreground"
                    style={{
                      fontFamily:
                        font.id === "mono"
                          ? EDITOR_MONO_FONT_CSS[settings.editor.monoFontFamily]
                          : UI_FONT_CSS[font.id],
                    }}
                  >
                    {font.sample}
                  </span>
                  <span className="mt-1 text-sm font-medium text-foreground">{font.label}</span>
                  <span className="font-mono text-xs text-muted-foreground">{font.caption}</span>
                </button>
              )
            })}
          </div>
        </div>
      </section>

      <section className="space-y-4 border-t border-border/80 pt-5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Inner IDE Content Typography</h3>
          <p className="text-xs text-foreground-subtle/75">
            Fonts and shared size for Draft prose, Source mode, code blocks, and diffs.
          </p>
        </div>

        <div className="space-y-1.5">
          <div className="text-sm font-medium text-foreground">Markdown Font</div>
          <div className="grid grid-cols-3 gap-2">
            {MARKDOWN_FONT_OPTIONS.map(font => {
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
                  <span
                    className={cn("text-xl leading-none text-foreground", font.sampleClass)}
                    style={
                      font.id === "mono"
                        ? { fontFamily: EDITOR_MONO_FONT_CSS[settings.editor.monoFontFamily] }
                        : undefined
                    }
                  >
                    {font.sample}
                  </span>
                  <span className="mt-1 text-sm font-medium text-foreground">{font.label}</span>
                  <span className="font-mono text-xs text-muted-foreground">{font.caption}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-sm font-medium text-foreground">Monospace Font</div>
          <div className="grid grid-cols-3 gap-2">
            {MONO_FONT_OPTIONS.map(font => {
              const selected = settings.editor.monoFontFamily === font.id
              return (
                <button
                  key={font.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => void onUpdateSettings({ editor: { monoFontFamily: font.id } })}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-md border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    selected
                      ? "border-accent-warm bg-accent-warm-soft/60 text-foreground"
                      : "border-border bg-panel/45 text-muted-foreground hover:border-border-strong hover:text-foreground"
                  )}
                >
                  <span
                    className="text-xl leading-none text-foreground"
                    style={{ fontFamily: EDITOR_MONO_FONT_CSS[font.id] }}
                  >
                    {font.sample}
                  </span>
                  <span className="mt-1 text-sm font-medium text-foreground">{font.label}</span>
                  <span className="font-mono text-xs text-muted-foreground">{font.caption}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between gap-2">
            <div className="text-sm font-medium text-foreground">Content Font Size</div>
            <span className="text-xs text-foreground-subtle/75">Applies to both Markdown and monospace views</span>
          </div>
          <div className="grid grid-cols-3 gap-1.5 rounded-md border border-border bg-panel p-1">
            {CONTENT_SIZE_OPTIONS.map(option => {
              const selected = activeContentSize === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => void onUpdateSettings({ editor: { fontSize: option.fontSize } })}
                  className={cn(
                    "flex flex-col items-center rounded-sm px-2 py-1.5 text-center transition-colors",
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span className="text-sm font-medium">{option.label}</span>
                  <span className="font-mono text-xs text-muted-foreground">{option.detail}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <div>
            <div className="text-sm font-medium text-foreground">Editor Width</div>
            <p className="text-xs text-foreground-subtle/75">Maximum line width for the Draft editor.</p>
          </div>
          <div className="grid grid-cols-2 gap-1.5 rounded-md border border-border bg-panel p-1">
            {EDITOR_WIDTH_OPTIONS.map(option => {
              const selected = settings.editor.proseWidth === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => void onUpdateSettings({ editor: { proseWidth: option.id } })}
                  className={cn(
                    "flex flex-col items-start rounded-sm px-3 py-1.5 text-left transition-colors",
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span className="text-sm font-medium">{option.label}</span>
                  <span className="text-xs text-muted-foreground">{option.detail}</span>
                </button>
              )
            })}
          </div>
        </div>

        <ToggleSwitch
          checked={settings.editor.showSourceLineNumbers}
          onCheckedChange={next => void onUpdateSettings({ editor: { showSourceLineNumbers: next } })}
          label="Show Source Mode Line Numbers"
          description="Show line numbers in Source mode."
        />

        <ToggleSwitch
          checked={settings.editor.sourceWordWrap}
          onCheckedChange={next => void onUpdateSettings({ editor: { sourceWordWrap: next } })}
          label="Wrap Lines in Source Mode"
          description="Wrap long lines instead of scrolling horizontally."
        />
      </section>

      <section className="space-y-3 border-t border-border/80 pt-5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Color Theme</h3>
            <p className="text-xs text-foreground-subtle/75">Click a theme to apply.</p>
          </div>
          <Badge variant="muted" className="shrink-0 font-mono text-xs">
            {filteredThemes.length === THEME_DEFINITIONS.length
              ? `${THEME_DEFINITIONS.length} themes`
              : `${filteredThemes.length} / ${THEME_DEFINITIONS.length}`}
          </Badge>
        </div>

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
                    "inline-flex items-center gap-1 rounded-xs px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    active ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="font-mono text-xs opacity-70">{tab.count}</span>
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
              className="h-7 w-full rounded-md border border-border bg-panel/70 pr-7 pl-7.5 text-sm text-foreground placeholder:text-foreground-subtle/50 focus:border-accent-warm/70 focus:outline-none focus:ring-1 focus:ring-ring"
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
            <p className="text-sm text-foreground-subtle/70">No themes match &ldquo;{themeSearch}&rdquo;.</p>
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
    </div>
  )
}
