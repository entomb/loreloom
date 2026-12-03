import { Popover as BasePopover } from "@base-ui/react/popover"
import { useMemo, useState } from "react"
import type { ReactNode } from "react"
import { Check, Palette, Search, X } from "lucide-react"
import type { ThemeId } from "@shared/domain-types"
import { Tooltip } from "@/components/ui/tooltip"
import type { ThemeDefinition } from "@/lib/themes"
import { DARK_THEMES, LIGHT_THEMES, THEME_DEFINITIONS } from "@/lib/themes"
import { cn } from "@/lib/utils"

export interface ThemeQuickPickerProps {
  activeTheme: ThemeId
  onSelectTheme: (themeId: ThemeId) => void
  onOpenThemeStudio: () => void
  tooltip: string
  tooltipSide?: "top" | "bottom" | "left" | "right"
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  triggerLabel: string
  triggerClassName?: string
  children: ReactNode
}

function ThemeSwatchStrip({ theme }: { theme: ThemeDefinition }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-3.5 w-9 shrink-0 overflow-hidden rounded-[3px] border"
      style={{ borderColor: theme.swatches.border }}
    >
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.rail }} />
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.panel }} />
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.bg }} />
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.accent }} />
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.text }} />
    </span>
  )
}

function matchesThemeQuery(theme: ThemeDefinition, needle: string): boolean {
  if (!needle) {
    return true
  }
  const sourceText = theme.source === "editorial" ? "editorial loreloom" : "shiki vs code vscode"
  return (
    theme.name.toLowerCase().includes(needle) ||
    theme.id.toLowerCase().includes(needle) ||
    theme.description.toLowerCase().includes(needle) ||
    theme.mode.includes(needle) ||
    sourceText.includes(needle)
  )
}

/**
 * Searchable 1-click popover displaying all curated dark/light IDE themes with live 5-zone swatches,
 * usable from both the Status Bar Theme pill and the Activity Rail Theme button.
 */
export function ThemeQuickPicker({
  activeTheme,
  onSelectTheme,
  onOpenThemeStudio,
  tooltip,
  tooltipSide = "top",
  side = "top",
  align = "end",
  triggerLabel,
  triggerClassName,
  children,
}: ThemeQuickPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")

  const needle = query.trim().toLowerCase()
  const filteredDark = useMemo(() => DARK_THEMES.filter(theme => matchesThemeQuery(theme, needle)), [needle])
  const filteredLight = useMemo(() => LIGHT_THEMES.filter(theme => matchesThemeQuery(theme, needle)), [needle])
  const totalMatches = filteredDark.length + filteredLight.length

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen)
    if (!nextOpen) {
      setQuery("")
    }
  }

  const handleSelect = (themeId: ThemeId): void => {
    onSelectTheme(themeId)
    handleOpenChange(false)
  }

  const handleOpenStudio = (): void => {
    handleOpenChange(false)
    onOpenThemeStudio()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      const firstMatch = filteredDark[0] ?? filteredLight[0]
      if (firstMatch) {
        event.preventDefault()
        handleSelect(firstMatch.id)
      }
    }
  }

  return (
    <BasePopover.Root open={open} onOpenChange={handleOpenChange}>
      <Tooltip content={tooltip} side={tooltipSide}>
        <BasePopover.Trigger aria-label={triggerLabel} className={triggerClassName}>
          {children}
        </BasePopover.Trigger>
      </Tooltip>

      <BasePopover.Portal>
        <BasePopover.Positioner side={side} align={align} sideOffset={6} className="z-50">
          <BasePopover.Popup
            aria-label="Color theme quick picker"
            className={cn(
              "flex w-68 flex-col overflow-hidden rounded-md border border-border-strong bg-surface text-foreground shadow-xl outline-none transition-all duration-100",
              "data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0",
              "data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0"
            )}
          >
            {/* Compact Search Header */}
            <div className="flex items-center gap-1.5 border-b border-border bg-panel/60 px-2.5 py-1.5">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={`Search ${THEME_DEFINITIONS.length} themes...`}
                aria-label="Filter themes"
                className="h-6 w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setQuery("")}
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>

            {/* Scrollable Dark / Light Grouped List */}
            <div className="max-h-72 overflow-y-auto p-1">
              {totalMatches === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">No matching themes.</div>
              ) : (
                <>
                  {filteredDark.length > 0 ? (
                    <div role="group" aria-label="Dark Themes">
                      <div className="px-2 py-1 text-[10px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                        Dark Themes ({filteredDark.length})
                      </div>
                      {filteredDark.map(theme => {
                        const isSelected = theme.id === activeTheme
                        return (
                          <button
                            key={theme.id}
                            type="button"
                            onClick={() => handleSelect(theme.id)}
                            className={cn(
                              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-foreground transition-colors outline-none hover:bg-surface-hover focus-visible:bg-surface-hover",
                              isSelected && "bg-accent-warm-soft/75 font-medium"
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <ThemeSwatchStrip theme={theme} />
                              <span className="truncate">{theme.name}</span>
                            </span>
                            {isSelected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
                          </button>
                        )
                      })}
                    </div>
                  ) : null}

                  {filteredDark.length > 0 && filteredLight.length > 0 ? (
                    <div className="my-1 h-px bg-border" role="separator" />
                  ) : null}

                  {filteredLight.length > 0 ? (
                    <div role="group" aria-label="Light Themes">
                      <div className="px-2 py-1 text-[10px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                        Light Themes ({filteredLight.length})
                      </div>
                      {filteredLight.map(theme => {
                        const isSelected = theme.id === activeTheme
                        return (
                          <button
                            key={theme.id}
                            type="button"
                            onClick={() => handleSelect(theme.id)}
                            className={cn(
                              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-foreground transition-colors outline-none hover:bg-surface-hover focus-visible:bg-surface-hover",
                              isSelected && "bg-accent-warm-soft/75 font-medium"
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <ThemeSwatchStrip theme={theme} />
                              <span className="truncate">{theme.name}</span>
                            </span>
                            {isSelected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </>
              )}
            </div>

            {/* Footer Studio Shortcut */}
            <div className="border-t border-border bg-panel/45 p-1">
              <button
                type="button"
                onClick={handleOpenStudio}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:bg-surface-hover"
              >
                <span className="flex items-center gap-2">
                  <Palette className="size-3.5 text-accent-warm" />
                  <span>Open Theme Studio...</span>
                </span>
                <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
                  ⌘,
                </kbd>
              </button>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}
