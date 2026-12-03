import { Button as BaseButton } from "@base-ui/react/button"
import { cva } from "class-variance-authority"
import type { VariantProps } from "class-variance-authority"
import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground shadow-xs hover:bg-primary/90",
        secondary: "bg-secondary/90 text-secondary-foreground border border-border/70 hover:bg-surface-hover",
        outline: "border border-border/70 bg-transparent text-foreground hover:bg-surface-hover",
        ghost: "text-muted-foreground/85 hover:bg-surface-hover/80 hover:text-foreground",
        accent: "bg-accent-warm-soft text-accent-warm border border-accent-warm/35 shadow-xs hover:bg-accent-warm/20",
        destructive: "bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90",
      },
      size: {
        default: "h-8 px-3",
        sm: "h-7 px-2.5 text-[11px]",
        xs: "h-6 px-2 text-[11px]",
        icon: "size-7",
        "icon-sm": "size-6",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export type ButtonProps = ComponentProps<typeof BaseButton> & VariantProps<typeof buttonVariants>

/** Base UI button styled with Loreloom IDE tokens. */
export function Button({ className, variant, size, ...props }: ButtonProps) {
  return <BaseButton className={cn(buttonVariants({ variant, size }), className)} {...props} />
}
