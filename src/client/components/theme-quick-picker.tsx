import type { ReactNode } from "react"
import { Check, Palette } from "lucide-react"
import type { ThemeId } from "@shared/domain-types"
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import type { ThemeDefinition } from "@/lib/themes"
import { DARK_THEMES, LIGHT_THEMES } from "@/lib/themes"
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
      className="inline-flex h-3.5 w-8 shrink-0 overflow-hidden rounded-[3px] border"
      style={{ borderColor: theme.swatches.border }}
    >
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.bg }} />
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.surface }} />
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.accent }} />
      <span className="h-full flex-1" style={{ backgroundColor: theme.swatches.text }} />
    </span>
  )
}

/**
 * Compact 1-click popover menu displaying all 10 curated dark/light IDE themes with live color swatches,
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
  return (
    <Menu>
      <Tooltip content={tooltip} side={tooltipSide}>
        <MenuTrigger aria-label={triggerLabel} className={triggerClassName}>
          {children}
        </MenuTrigger>
      </Tooltip>

      <MenuContent side={side} align={align} className="w-60 max-h-[70vh] overflow-y-auto">
        <MenuGroup>
          <MenuGroupLabel>Dark Themes</MenuGroupLabel>
          {DARK_THEMES.map(theme => {
            const isSelected = theme.id === activeTheme
            return (
              <MenuItem
                key={theme.id}
                onClick={() => onSelectTheme(theme.id)}
                className={cn(isSelected && "bg-accent-warm-soft/75 font-medium")}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ThemeSwatchStrip theme={theme} />
                  <span className="truncate">{theme.name}</span>
                </span>
                {isSelected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
              </MenuItem>
            )
          })}
        </MenuGroup>

        <MenuSeparator />

        <MenuGroup>
          <MenuGroupLabel>Light Themes</MenuGroupLabel>
          {LIGHT_THEMES.map(theme => {
            const isSelected = theme.id === activeTheme
            return (
              <MenuItem
                key={theme.id}
                onClick={() => onSelectTheme(theme.id)}
                className={cn(isSelected && "bg-accent-warm-soft/75 font-medium")}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ThemeSwatchStrip theme={theme} />
                  <span className="truncate">{theme.name}</span>
                </span>
                {isSelected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
              </MenuItem>
            )
          })}
        </MenuGroup>

        <MenuSeparator />

        <MenuItem onClick={onOpenThemeStudio}>
          <span className="flex items-center gap-2 text-muted-foreground">
            <Palette className="size-3.5 text-accent-warm" />
            <span>Open Theme Studio...</span>
          </span>
          <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
            ⌘,
          </kbd>
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}
