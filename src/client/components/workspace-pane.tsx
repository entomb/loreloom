import { FileText, GitBranch, Layers, Sparkles } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

export type WorkspaceTab = "blueprint" | "draft"

export interface WorkspacePaneProps {
  activeTab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
}

interface OutlinePreviewItem {
  id: string
  level: "H2" | "H3"
  title: string
  prompt: string
  status: "synced" | "draft" | "empty"
  nested?: boolean
}

const OUTLINE_PREVIEW: OutlinePreviewItem[] = [
  {
    id: "sec_intro",
    level: "H2",
    title: "Why linear chat breaks on long-form drafts",
    prompt: "Contrast quick prose generation against losing section hierarchy as drafts grow.",
    status: "synced",
  },
  {
    id: "sec_blueprint",
    level: "H2",
    title: "Blueprint-first writing in plain Markdown",
    prompt: "Explain 1:1 section mapping while keeping .md files portable and frontmatter-free.",
    status: "draft",
  },
  {
    id: "sec_isolation",
    level: "H3",
    title: "Regenerating one branch without clobbering edits",
    prompt: "Show scoped section generation and accept/reject diff review.",
    status: "empty",
    nested: true,
  },
]

const STATUS_BADGE_VARIANT: Record<OutlinePreviewItem["status"], "warm" | "default" | "muted"> = {
  synced: "warm",
  draft: "default",
  empty: "muted",
}

/** Center IDE pane switching between Blueprint Tree and Draft Editor views. */
export function WorkspacePane({ activeTab, onTabChange }: WorkspacePaneProps) {
  return (
    <main className="flex h-full min-w-0 flex-col bg-background text-foreground">
      <Tabs
        value={activeTab}
        onValueChange={value => {
          if (value === "blueprint" || value === "draft") {
            onTabChange(value)
          }
        }}
        className="flex h-full min-h-0 flex-col"
      >
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-panel/60 px-3">
          <div className="flex items-center gap-3">
            <TabsList aria-label="Workspace view">
              <TabsTrigger value="blueprint">
                <GitBranch className="size-3.5" />
                <span>Blueprint</span>
              </TabsTrigger>
              <TabsTrigger value="draft">
                <FileText className="size-3.5" />
                <span>Draft</span>
              </TabsTrigger>
            </TabsList>
            <span className="hidden font-mono text-[11px] text-muted-foreground sm:inline">No active article</span>
          </div>

          <Badge variant="muted" className="font-mono text-[10px]">
            IDE Shell
          </Badge>
        </div>

        <TabsContent value="blueprint" className="overflow-y-auto">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-8 py-10">
            <header className="space-y-2 border-b border-border pb-6">
              <div className="flex items-center gap-2">
                <Badge variant="warm">Blueprint View</Badge>
                <span className="font-mono text-[11px] text-muted-foreground">1:1 Markdown section tree</span>
              </div>
              <h1 className="font-serif text-3xl font-medium tracking-tight text-foreground">
                Structure the argument before expanding prose
              </h1>
              <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
                Each article owns a hierarchical outline stored under{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
                  .loreloom/articles/
                </code>
                . Reorder nodes to move Markdown sections deterministically, or expand a single branch with AI.
              </p>
            </header>

            <section aria-label="Blueprint structure preview" className="space-y-2.5">
              <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                <span className="flex items-center gap-1.5 uppercase tracking-[0.07em]">
                  <Layers className="size-3.5 text-accent-warm" />
                  Outline Preview
                </span>
                <span className="font-mono">Interactive tree arrives in Slice 04</span>
              </div>

              <div className="space-y-2">
                {OUTLINE_PREVIEW.map(item => (
                  <div
                    key={item.id}
                    className={`rounded-md border border-border bg-surface/75 p-3.5 transition-colors hover:border-border-strong ${
                      item.nested ? "ml-7 border-l-2 border-l-accent-warm/50" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono text-[10px] font-medium text-muted-foreground">{item.level}</span>
                        <span className="truncate text-sm font-medium text-foreground">{item.title}</span>
                      </div>
                      <Badge variant={STATUS_BADGE_VARIANT[item.status]} className="shrink-0 font-mono">
                        {item.status}
                      </Badge>
                    </div>
                    <p className="mt-1.5 pl-6 text-xs leading-relaxed text-muted-foreground">{item.prompt}</p>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </TabsContent>

        <TabsContent value="draft" className="overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[68ch] flex-col gap-5 px-8 py-12">
            <div className="flex items-center gap-2">
              <Badge variant="muted">Draft View</Badge>
              <span className="font-mono text-[11px] text-muted-foreground">TipTap editor arrives in Slice 03</span>
            </div>

            <h1 className="font-serif text-4xl font-medium leading-tight tracking-tight text-foreground">
              Clean Markdown prose, with surgical AI diff review
            </h1>

            <p className="font-serif text-lg leading-relaxed text-muted-foreground">
              Select an article from the Explorer once a workspace is open. Loreloom keeps your{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">.md</code> files
              readable in any editor while linking headings directly to your Blueprint Tree.
            </p>

            <div className="mt-2 rounded-md border border-border bg-surface/65 p-4 text-xs text-muted-foreground">
              <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
                <Sparkles className="size-3.5 text-accent-warm" />
                <span>Zero silent overwrites</span>
              </div>
              Every rewrite proposed from a blueprint node or highlighted passage opens as an explicit accept/reject
              diff before touching disk, with automatic snapshots in{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                .loreloom/history.git
              </code>
              .
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </main>
  )
}
