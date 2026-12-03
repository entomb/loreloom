import { BookMarked, FolderOpen, PanelLeftClose } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { Tooltip } from "@/components/ui/tooltip"

export interface ExplorerPaneProps {
  onCollapse: () => void
  onOpenCommandPalette: () => void
}

/** Left IDE sidebar housing the local folder explorer and per-article attached context. */
export function ExplorerPane({ onCollapse, onOpenCommandPalette }: ExplorerPaneProps) {
  return (
    <aside className="flex h-full flex-col bg-panel text-foreground select-none">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
        <span className="text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">Explorer</span>
        <Tooltip content="Hide Explorer (⌘B)" side="right">
          <Button variant="ghost" size="icon-sm" aria-label="Hide Explorer sidebar" onClick={onCollapse}>
            <PanelLeftClose className="size-3.5" />
          </Button>
        </Tooltip>
      </div>

      <div className="flex flex-1 flex-col justify-between overflow-y-auto p-3">
        <div className="rounded-md border border-dashed border-border-strong bg-background/50 p-3.5">
          <div className="mb-2 flex items-center gap-2 text-xs font-medium text-foreground">
            <FolderOpen className="size-3.5 text-accent-warm" />
            <span>No folder open</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Open a local folder of plain{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">.md</code> files.
            Loreloom keeps studio metadata inside{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">.loreloom/</code>.
          </p>
          <div className="mt-3 flex items-center justify-between gap-2">
            <Badge variant="muted" className="font-mono text-[10px]">
              Slice 02
            </Badge>
            <Button variant="ghost" size="xs" onClick={onOpenCommandPalette}>
              Commands
            </Button>
          </div>
        </div>

        <div className="mt-4 pt-3">
          <Separator className="mb-3" />
          <div className="mb-2 flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
              <BookMarked className="size-3 text-muted-foreground" />
              Attached Context
            </span>
            <Badge variant="outline" className="font-mono text-[10px]">
              0
            </Badge>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Brand voice, product notes, and ICP docs attached to the active article will list here.
          </p>
        </div>
      </div>
    </aside>
  )
}
