import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip"
import type { ReactElement, ReactNode } from "react"
import { cn } from "@/lib/utils"

export const TooltipProvider = BaseTooltip.Provider

export interface TooltipProps {
  content: ReactNode
  children: ReactElement
  side?: "top" | "bottom" | "left" | "right"
  className?: string
}

/** Lightweight Base UI tooltip wrapper for IDE icon buttons and shortcuts. */
export function Tooltip({ content, children, side = "bottom", className }: TooltipProps) {
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} sideOffset={6} className="z-50">
          <BaseTooltip.Popup
            className={cn(
              "rounded-md border border-border-strong bg-surface px-2 py-1 text-[11px] font-medium text-foreground shadow-md transition-opacity duration-100",
              "data-[starting-style]:opacity-0 data-[ending-style]:opacity-0",
              className
            )}
          >
            {content}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  )
}
