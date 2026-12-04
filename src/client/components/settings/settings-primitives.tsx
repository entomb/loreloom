import type { ReactNode } from "react"
import { ChevronRight } from "lucide-react"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"

export interface ToggleSwitchProps {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  label: string
  description: string
  disabled?: boolean
}

/** Framed settings row pairing a label and short plain-English description with the shared `Switch` control. */
export function ToggleSwitch({ checked, onCheckedChange, label, description, disabled = false }: ToggleSwitchProps) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
      <div className="min-w-0">
        <div className="text-xs font-medium text-foreground">{label}</div>
        <p className="mt-0.5 text-[11px] leading-snug text-foreground-subtle/75">{description}</p>
      </div>
      <Switch checked={checked} onCheckedChange={onCheckedChange} ariaLabel={label} disabled={disabled} />
    </div>
  )
}

export interface SettingsDisclosureProps {
  id: string
  title: string
  summary: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}

/** Collapsible secondary disclosure card used for advanced settings subsections. */
export function SettingsDisclosure({ id, title, summary, open, onToggle, children }: SettingsDisclosureProps) {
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
