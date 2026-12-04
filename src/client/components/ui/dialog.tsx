import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

export const Dialog = BaseDialog.Root
export const DialogTrigger = BaseDialog.Trigger
export const DialogClose = BaseDialog.Close

export function DialogContent({
  className,
  viewportClassName,
  children,
  ...props
}: ComponentProps<typeof BaseDialog.Popup> & { viewportClassName?: string }) {
  return (
    <BaseDialog.Portal>
      <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
      <BaseDialog.Viewport
        className={cn("fixed inset-0 z-50 flex items-start justify-center p-4 pt-[14vh]", viewportClassName)}
      >
        <BaseDialog.Popup
          className={cn(
            "w-full max-w-lg overflow-hidden rounded-lg border border-border-strong bg-surface text-foreground shadow-2xl outline-none transition-all duration-150",
            "data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0",
            "data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0",
            className
          )}
          {...props}
        >
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  )
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof BaseDialog.Title>) {
  return <BaseDialog.Title className={cn("text-base font-medium text-foreground", className)} {...props} />
}

export function DialogDescription({ className, ...props }: ComponentProps<typeof BaseDialog.Description>) {
  return <BaseDialog.Description className={cn("text-sm text-muted-foreground", className)} {...props} />
}
