import { GitBranch } from "lucide-react"
import type { NodeStatus, SectionGutterItem } from "@shared/domain-types"
import { formatSectionHeadingLabel } from "@shared/domain-types"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

const GUTTER_STATUS_DOT: Record<NodeStatus, { dotClass: string; label: string }> = {
  synced: { dotClass: "bg-status-ok", label: "Synced" },
  draft: { dotClass: "bg-foreground/60", label: "Draft" },
  empty: { dotClass: "bg-muted-foreground/45", label: "Empty" },
  stale: { dotClass: "bg-status-warn", label: "Stale prompt" },
  unlinked: { dotClass: "bg-destructive", label: "Unlinked from Draft" },
}

export interface DraftSectionOutlineProps {
  sectionGutter: readonly SectionGutterItem[]
  activeNodeId: string | null
  showBlueprintStatuses: boolean
  onFocusSection: (item: SectionGutterItem) => void
  onJumpToBlueprintNode?: (nodeId: string) => void
}

/** Collapsible Section / Outline sidebar beside the Draft editor surface. */
export function DraftSectionOutline({
  sectionGutter,
  activeNodeId,
  showBlueprintStatuses,
  onFocusSection,
  onJumpToBlueprintNode,
}: DraftSectionOutlineProps) {
  return (
    <aside
      aria-label="Draft section outline"
      className="hidden w-52 shrink-0 flex-col border-r border-border bg-panel/45 sm:flex"
    >
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border/70 px-2.5">
        <span className="font-mono text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          {showBlueprintStatuses ? "Sections" : "Outline"}
        </span>
        <span className="font-mono text-xs text-muted-foreground">{sectionGutter.length}</span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {sectionGutter.length === 0 ? (
          <p className="px-2 py-4 text-xs leading-relaxed text-foreground-subtle/65">No headings yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {sectionGutter.map(item => {
              const statusDot = GUTTER_STATUS_DOT[item.status]
              const isLinked = item.startLine !== null
              const isActive = activeNodeId === item.nodeId

              return (
                <li key={item.nodeId} className="group flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (isLinked) {
                        onFocusSection(item)
                      } else {
                        onJumpToBlueprintNode?.(item.nodeId)
                      }
                    }}
                    style={{ paddingLeft: `${Math.min(item.depth, 3) * 10 + 6}px` }}
                    title={
                      showBlueprintStatuses
                        ? isLinked
                          ? `${item.title} (${statusDot.label} · line ${item.startLine})`
                          : `${item.title} (${statusDot.label} · open in Blueprint)`
                        : `${item.title} (line ${item.startLine})`
                    }
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-1.5 rounded-sm py-1 pr-1.5 text-left text-xs transition-colors",
                      isActive
                        ? "bg-accent-warm-soft/80 font-medium text-foreground"
                        : "text-foreground/80 hover:bg-surface-hover/75 hover:text-foreground",
                      !isLinked && "italic text-muted-foreground"
                    )}
                  >
                    {showBlueprintStatuses ? (
                      <span
                        aria-label={statusDot.label}
                        className={cn("size-1.5 shrink-0 rounded-full", statusDot.dotClass)}
                      />
                    ) : null}
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {formatSectionHeadingLabel(item.headingLevel)}
                    </span>
                    <span className="truncate">{item.title || "Untitled"}</span>
                  </button>

                  {onJumpToBlueprintNode ? (
                    <Tooltip content="Open card in Blueprint" side="right">
                      <button
                        type="button"
                        aria-label={`Open ${item.title} in Blueprint`}
                        onClick={() => onJumpToBlueprintNode(item.nodeId)}
                        className="shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-surface hover:text-accent-warm group-hover:opacity-100 focus-visible:opacity-100"
                      >
                        <GitBranch className="size-3" />
                      </button>
                    </Tooltip>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </aside>
  )
}
