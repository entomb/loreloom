import { Tabs as BaseTabs } from "@base-ui/react/tabs"
import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

export function Tabs({ className, ...props }: ComponentProps<typeof BaseTabs.Root>) {
  return <BaseTabs.Root className={cn("flex flex-col", className)} {...props} />
}

export function TabsList({ className, ...props }: ComponentProps<typeof BaseTabs.List>) {
  return (
    <BaseTabs.List
      className={cn(
        "relative inline-flex items-center gap-0.5 rounded-md border border-border/60 bg-panel/90 p-0.5",
        className
      )}
      {...props}
    />
  )
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof BaseTabs.Tab>) {
  return (
    <BaseTabs.Tab
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-[5px] border border-transparent px-2.5 py-1 text-sm font-medium text-muted-foreground/85 transition-colors outline-none",
        "hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
        "data-[active]:border-border/60 data-[active]:bg-surface data-[active]:text-foreground data-[active]:shadow-xs",
        className
      )}
      {...props}
    />
  )
}

export function TabsContent({ className, ...props }: ComponentProps<typeof BaseTabs.Panel>) {
  return <BaseTabs.Panel className={cn("flex-1 min-h-0 outline-none", className)} {...props} />
}
