import { useCallback, useMemo, useState } from "react"
import { FileText, GitBranch, Layers, Loader2, RefreshCw, Sparkles } from "lucide-react"
import type { WorkspaceFileResponse } from "@shared/api-contracts"
import { DraftEditor } from "@/components/draft-editor"
import { Badge } from "@/components/ui/badge"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { WriteFileApiOptions } from "@/lib/api"
import { cn } from "@/lib/utils"

export type WorkspaceTab = "blueprint" | "draft"

export interface WorkspacePaneProps {
  activeTab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  activeFile: WorkspaceFileResponse | null
  isLoadingFile: boolean
  lastSyncedAt: string | null
  onSaveFile: (filePath: string, content: string, options?: WriteFileApiOptions) => Promise<WorkspaceFileResponse>
  onAcceptDiskFile: (file: WorkspaceFileResponse) => void
}

interface OutlinePreviewItem {
  id: string
  level: "H1" | "H2" | "H3" | "H4"
  title: string
  prompt?: string
  status: "synced" | "draft" | "empty"
  nested?: boolean
}

const DEFAULT_OUTLINE_PREVIEW: OutlinePreviewItem[] = [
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

function extractHeadingsForOutline(markdown: string): OutlinePreviewItem[] {
  const items: OutlinePreviewItem[] = []
  const lines = markdown.replaceAll("\r\n", "\n").split("\n")
  let inCodeFence = false

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim()
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence) {
      continue
    }
    const match = /^(#{2,4})\s+(.*)$/.exec(trimmed)
    if (!match) {
      continue
    }
    const depth = match[1]?.length ?? 2
    const level = depth === 2 ? "H2" : depth === 3 ? "H3" : "H4"
    items.push({
      id: `heading_${index}`,
      level,
      title: match[2] ?? "",
      status: "synced",
      nested: depth > 2,
    })
  }
  return items
}

function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) {
    return 0
  }
  return trimmed.split(/\s+/).length
}

/** Center IDE pane switching between Blueprint Tree and Draft Markdown views. */
export function WorkspacePane({
  activeTab,
  onTabChange,
  activeFile,
  isLoadingFile,
  lastSyncedAt,
  onSaveFile,
  onAcceptDiskFile,
}: WorkspacePaneProps) {
  const [draftOverride, setDraftOverride] = useState<{ path: string; content: string } | null>(null)

  const activeFilePath = activeFile?.path ?? null
  const handleDraftContentChange = useCallback(
    (content: string): void => {
      if (!activeFilePath) {
        return
      }
      setDraftOverride({ path: activeFilePath, content })
    },
    [activeFilePath]
  )

  const effectiveContent = activeFile
    ? draftOverride?.path === activeFile.path
      ? draftOverride.content
      : activeFile.content
    : ""
  const extractedHeadings = useMemo(
    () => (activeFile ? extractHeadingsForOutline(effectiveContent) : []),
    [activeFile, effectiveContent]
  )
  const wordCount = useMemo(() => (activeFile ? countWords(effectiveContent) : 0), [activeFile, effectiveContent])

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
        <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border bg-panel/60 px-3">
          <div className="flex min-w-0 items-center gap-3">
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

            <span
              title={activeFile?.path ?? undefined}
              className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline"
            >
              {activeFile ? activeFile.path : "No active article"}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {activeFile && lastSyncedAt ? (
              <span className="hidden items-center gap-1 font-mono text-[10px] text-status-ok md:inline-flex">
                <RefreshCw className="size-2.5" />
                <span>Synced</span>
              </span>
            ) : null}

            {activeFile ? (
              <Badge variant="muted" className="font-mono text-[10px]">
                {wordCount} {wordCount === 1 ? "word" : "words"}
              </Badge>
            ) : (
              <Badge variant="muted" className="font-mono text-[10px]">
                Workspace
              </Badge>
            )}
          </div>
        </div>

        {/* Blueprint Tab */}
        <TabsContent value="blueprint" className="overflow-y-auto">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-8 py-10">
            <header className="space-y-2 border-b border-border pb-6">
              <div className="flex items-center gap-2">
                <Badge variant="warm">Blueprint View</Badge>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {activeFile ? activeFile.path : "1:1 Markdown section tree"}
                </span>
              </div>
              <h1 className="font-serif text-3xl font-medium tracking-tight text-foreground">
                {activeFile ? "Detected section hierarchy" : "Structure the argument before expanding prose"}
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
                  {activeFile ? "Active File Headings" : "Outline Preview"}
                </span>
                <span className="font-mono">Interactive tree arrives in Slice 04</span>
              </div>

              {activeFile && extractedHeadings.length === 0 ? (
                <div className="rounded-md border border-dashed border-border-strong bg-surface/50 p-5 text-xs text-muted-foreground">
                  No <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">##</code>–
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">####</code> headings detected in{" "}
                  <code className="font-mono text-foreground">{activeFile.path}</code> yet.
                </div>
              ) : (
                <div className="space-y-2">
                  {(activeFile ? extractedHeadings : DEFAULT_OUTLINE_PREVIEW).map(item => (
                    <div
                      key={item.id}
                      className={cn(
                        "rounded-md border border-border bg-surface/75 p-3.5 transition-colors hover:border-border-strong",
                        item.nested && "ml-7 border-l-2 border-l-accent-warm/50"
                      )}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="font-mono text-[10px] font-medium text-muted-foreground">{item.level}</span>
                          <span className="truncate text-sm font-medium text-foreground">{item.title}</span>
                        </div>
                        <Badge variant={STATUS_BADGE_VARIANT[item.status]} className="shrink-0 font-mono">
                          {item.status}
                        </Badge>
                      </div>
                      {item.prompt ? (
                        <p className="mt-1.5 pl-6 text-xs leading-relaxed text-muted-foreground">{item.prompt}</p>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </TabsContent>

        {/* Draft Tab */}
        <TabsContent value="draft" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {isLoadingFile ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>Loading Markdown file...</span>
            </div>
          ) : activeFile ? (
            <DraftEditor
              file={activeFile}
              onSaveFile={onSaveFile}
              onAcceptDiskFile={onAcceptDiskFile}
              onDraftContentChange={handleDraftContentChange}
            />
          ) : (
            <div className="overflow-y-auto">
              <div className="mx-auto flex w-full max-w-[68ch] flex-col gap-5 px-8 py-12">
                <div className="flex items-center gap-2">
                  <Badge variant="muted">Draft View</Badge>
                  <span className="font-mono text-[11px] text-muted-foreground">Select a Markdown file to edit</span>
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
            </div>
          )}
        </TabsContent>
      </Tabs>
    </main>
  )
}
