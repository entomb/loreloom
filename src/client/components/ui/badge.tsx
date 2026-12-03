import { cva } from "class-variance-authority"
import type { VariantProps } from "class-variance-authority"
import type { HTMLAttributes } from "react"
import { cn } from "@/lib/utils"

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium tracking-wide border transition-colors",
  {
    variants: {
      variant: {
        default: "border-border bg-surface text-foreground",
        muted: "border-border/80 bg-muted text-muted-foreground",
        warm: "border-accent-warm/35 bg-accent-warm-soft text-accent-warm",
        outline: "border-border bg-transparent text-muted-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

export type BadgeProps = HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>

/** Compact status or metadata badge for IDE chrome and blueprint cards. */
export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />
}
