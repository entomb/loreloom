import { MessageSquare, PanelRightClose, SendHorizontal, Sparkles } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"

export interface ChatPaneProps {
  onCollapse: () => void
}

/** Right IDE sidebar hosting the per-article AI writing chat shell. */
export function ChatPane({ onCollapse }: ChatPaneProps) {
  return (
    <aside className="flex h-full flex-col bg-panel text-foreground">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
            Article Chat
          </span>
          <Badge variant="outline" className="font-mono text-[10px]">
            OpenCode
          </Badge>
        </div>
        <Tooltip content="Hide Chat (⌘J)" side="left">
          <Button variant="ghost" size="icon-sm" aria-label="Hide Chat panel" onClick={onCollapse}>
            <PanelRightClose className="size-3.5" />
          </Button>
        </Tooltip>
      </div>

      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-5 py-8 text-center">
        <div className="mb-3 flex size-9 items-center justify-center rounded-lg border border-border bg-surface text-accent-warm">
          <MessageSquare className="size-4" />
        </div>
        <h2 className="text-xs font-medium text-foreground">Per-article agent session</h2>
        <p className="mt-1.5 max-w-[26ch] text-xs leading-relaxed text-muted-foreground">
          Each article keeps one persistent OpenCode thread grounded in its Blueprint and attached context files.
        </p>
        <Badge variant="muted" className="mt-4 font-mono text-[10px]">
          Wired in Slice 06
        </Badge>
      </div>

      <div className="shrink-0 border-t border-border p-3">
        <div className="rounded-md border border-border bg-surface p-2.5">
          <div className="mb-2 flex items-center justify-between gap-2">
            <Badge variant="warm" className="gap-1 font-mono text-[10px]">
              <Sparkles className="size-2.5" />
              Target: Article
            </Badge>
            <span className="font-mono text-[10px] text-muted-foreground">Model pending</span>
          </div>
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              disabled
              placeholder="Open an article to start drafting with AI..."
              aria-label="Article chat prompt"
              className="w-full resize-none bg-transparent text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none disabled:cursor-not-allowed disabled:opacity-70"
            />
            <Button variant="secondary" size="icon-sm" disabled aria-label="Send message">
              <SendHorizontal className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </aside>
  )
}
