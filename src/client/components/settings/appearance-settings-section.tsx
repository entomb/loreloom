import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check, Minus, Plus, Search, X } from "lucide-react"
import type { EditorFontFamily, ProseWidth, StudioSettings, StudioSettingsPatch, UiDensity } from "@shared/domain-types"
import { ToggleSwitch } from "@/components/settings/settings-primitives"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ThemeDefinition } from "@/lib/themes"
import { DARK_THEMES, LIGHT_THEMES, THEME_DEFINITIONS } from "@/lib/themes"
import { cn } from "@/lib/utils"

const FONT_SIZE_DEBOUNCE_MS = 180

const FONT_OPTIONS: ReadonlyArray<{
  id: EditorFontFamily
  label: string
  sample: string
  sampleClass: string
  caption: string
}> = [
  { id: "serif", label: "Editorial Serif", sample: "Aa", sampleClass: "font-serif", caption: "Newsreader" },
  { id: "sans", label: "Clean Sans", sample: "Aa", sampleClass: "font-sans", caption: "Inter" },
  { id: "mono", label: "JetBrains Mono", sample: "Aa", sampleClass: "font-mono", caption: "Monospace" },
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

export interface AppearanceSettingsSectionProps {
  settings: StudioSettings
  onUpdateSettings: (patch: StudioSettingsPatch) => Promise<unknown>
}

/** Settings → Appearance tab covering Theme Studio, typography, debounced font size slider, prose width, and UI density. */
export function AppearanceSettingsSection({ settings, onUpdateSettings }: AppearanceSettingsSectionProps) {
  const [themeModeFilter, setThemeModeFilter] = useState<"all" | "dark" | "light">("all")
  const [themeSearch, setThemeSearch] = useState("")
  const [pendingFontSize, setPendingFontSize] = useState<{ base: number; value: number } | null>(null)
  const fontSizeTimerRef = useRef<number | null>(null)
  const lastCommittedFontSizeRef = useRef(settings.editor.fontSize)

  useEffect(() => {
    lastCommittedFontSizeRef.current = settings.editor.fontSize
  }, [settings.editor.fontSize])

  useEffect(
    () => () => {
      if (fontSizeTimerRef.current !== null) {
        window.clearTimeout(fontSizeTimerRef.current)
      }
    },
    []
  )

  const displayedFontSize =
    pendingFontSize && pendingFontSize.base === settings.editor.fontSize
      ? pendingFontSize.value
      : settings.editor.fontSize

  const commitFontSize = useCallback(
    (nextSize: number): void => {
      if (fontSizeTimerRef.current !== null) {
        window.clearTimeout(fontSizeTimerRef.current)
        fontSizeTimerRef.current = null
      }
      setPendingFontSize(null)
      if (nextSize === lastCommittedFontSizeRef.current) {
        return
      }
      lastCommittedFontSizeRef.current = nextSize
      void onUpdateSettings({ editor: { fontSize: nextSize } })
    },
    [onUpdateSettings]
  )

  const handleSliderChange = (nextSize: number): void => {
    setPendingFontSize({ base: settings.editor.fontSize, value: nextSize })
    if (fontSizeTimerRef.current !== null) {
      window.clearTimeout(fontSizeTimerRef.current)
    }
    // Debounce range slider drag ticks so PUT /api/settings fires once after dragging settles.
    fontSizeTimerRef.current = window.setTimeout(() => {
      fontSizeTimerRef.current = null
      commitFontSize(nextSize)
    }, FONT_SIZE_DEBOUNCE_MS)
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
                    active ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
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
                <span className={cn("text-lg leading-none text-foreground", font.sampleClass)}>{font.sample}</span>
                <span className="mt-1 text-xs font-medium text-foreground">{font.label}</span>
                <span className="font-mono text-[10px] text-muted-foreground">{font.caption}</span>
              </button>
            )
          })}
        </div>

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
              disabled={displayedFontSize <= 14}
              onClick={() => commitFontSize(Math.max(14, displayedFontSize - 1))}
            >
              <Minus className="size-3" />
            </Button>
            <input
              type="range"
              min={14}
              max={20}
              step={1}
              aria-label="Editor font size"
              value={displayedFontSize}
              onChange={event => handleSliderChange(Number(event.target.value))}
              onPointerUp={() => commitFontSize(displayedFontSize)}
              onKeyUp={() => commitFontSize(displayedFontSize)}
              className="w-28 accent-accent-warm cursor-pointer"
            />
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Increase font size"
              disabled={displayedFontSize >= 20}
              onClick={() => commitFontSize(Math.min(20, displayedFontSize + 1))}
            >
              <Plus className="size-3" />
            </Button>
            <span className="w-10 text-right font-mono text-xs font-medium text-foreground">{displayedFontSize}px</span>
          </div>
        </div>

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
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span className="text-xs font-medium">{option.label}</span>
                  <span className="font-mono text-[10px] text-muted-foreground">{option.detail}</span>
                </button>
              )
            })}
          </div>
        </div>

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
                    selected ? "bg-surface text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span className="text-xs font-medium">{option.label}</span>
                  <span className="text-[10px] text-muted-foreground">{option.detail}</span>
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
      </section>
    </div>
  )
}
