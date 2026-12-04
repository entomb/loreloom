import { cn } from "@/lib/utils"

export interface SwitchProps {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  ariaLabel: string
  disabled?: boolean
  className?: string
}

/** Accessible binary switch control styled with active studio theme tokens. */
export function Switch({ checked, onCheckedChange, ariaLabel, disabled = false, className }: SwitchProps) {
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
        disabled && "pointer-events-none opacity-45",
        className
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
