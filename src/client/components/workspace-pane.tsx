import { useMemo, useState } from "react"
import type { ReactNode } from "react"
import { Code2, Eye, FileText, GitBranch, Layers, Loader2, RefreshCw, Sparkles } from "lucide-react"
import type { WorkspaceFileResponse } from "@shared/api-contracts"
import { Badge } from "@/components/ui/badge"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"

export type WorkspaceTab = "blueprint" | "draft"

type DraftRenderMode = "preview" | "source"

export interface WorkspacePaneProps {
  activeTab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  activeFile: WorkspaceFileResponse | null
  isLoadingFile: boolean
  lastSyncedAt: string | null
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

interface MarkdownBlock {
  type: "heading" | "paragraph" | "code" | "blockquote" | "list" | "hr"
  level?: number
  ordered?: boolean
  language?: string
  lines: string[]
}

function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n")
  const blocks: MarkdownBlock[] = []
  let index = 0

  while (index < lines.length) {
    const rawLine = lines[index] ?? ""
    const trimmed = rawLine.trim()

    if (trimmed === "") {
      index += 1
      continue
    }

    if (trimmed.startsWith("```")) {
      const language = trimmed.slice(3).trim()
      const codeLines: string[] = []
      index += 1
      while (index < lines.length && !(lines[index] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[index] ?? "")
        index += 1
      }
      if (index < lines.length) {
        index += 1
      }
      blocks.push({ type: "code", language, lines: codeLines })
      continue
    }

    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push({ type: "hr", lines: [] })
      index += 1
      continue
    }

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1]?.length ?? 1,
        lines: [headingMatch[2] ?? ""],
      })
      index += 1
      continue
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = []
      while (index < lines.length && (lines[index] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[index] ?? "").trim().replace(/^>\s?/, ""))
        index += 1
      }
      blocks.push({ type: "blockquote", lines: quoteLines })
      continue
    }

    if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const ordered = /^\d+\.\s+/.test(trimmed)
      const listLines: string[] = []
      const itemRegex = ordered ? /^\d+\.\s+(.*)$/ : /^[-*+]\s+(.*)$/
      while (index < lines.length) {
        const match = itemRegex.exec((lines[index] ?? "").trim())
        if (!match) {
          break
        }
        listLines.push(match[1] ?? "")
        index += 1
      }
      blocks.push({ type: "list", ordered, lines: listLines })
      continue
    }

    const paragraphLines: string[] = []
    while (index < lines.length) {
      const candidate = (lines[index] ?? "").trim()
      if (
        candidate === "" ||
        candidate.startsWith("```") ||
        candidate.startsWith(">") ||
        /^#{1,6}\s+/.test(candidate) ||
        /^[-*+]\s+/.test(candidate) ||
        /^\d+\.\s+/.test(candidate) ||
        /^([-*_])\1{2,}$/.test(candidate)
      ) {
        break
      }
      paragraphLines.push(lines[index] ?? "")
      index += 1
    }
    blocks.push({ type: "paragraph", lines: paragraphLines })
  }

  return blocks
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null = tokenRegex.exec(text)

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith("`")) {
      nodes.push(
        <code key={match.index} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-foreground">
          {token.slice(1, -1)}
        </code>
      )
    } else if (token.startsWith("**")) {
      nodes.push(
        <strong key={match.index} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>
      )
    } else if (token.startsWith("*")) {
      nodes.push(
        <em key={match.index} className="italic">
          {token.slice(1, -1)}
        </em>
      )
    }
    lastIndex = match.index + token.length
    match = tokenRegex.exec(text)
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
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
export function WorkspacePane({ activeTab, onTabChange, activeFile, isLoadingFile, lastSyncedAt }: WorkspacePaneProps) {
  const [renderMode, setRenderMode] = useState<DraftRenderMode>("preview")

  const blocks = useMemo(() => (activeFile ? parseMarkdownBlocks(activeFile.content) : []), [activeFile])
  const extractedHeadings = useMemo(
    () => (activeFile ? extractHeadingsForOutline(activeFile.content) : []),
    [activeFile]
  )
  const wordCount = useMemo(() => (activeFile ? countWords(activeFile.content) : 0), [activeFile])
  const sourceLines = useMemo(
    () => (activeFile ? activeFile.content.replaceAll("\r\n", "\n").split("\n") : []),
    [activeFile]
  )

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
            <>
              <div className="flex h-8 shrink-0 items-center justify-between border-b border-border/70 bg-background px-4">
                <div className="flex items-center gap-1 rounded-md border border-border bg-panel/70 p-0.5">
                  <button
                    type="button"
                    onClick={() => setRenderMode("preview")}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium transition-colors",
                      renderMode === "preview"
                        ? "bg-surface text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Eye className="size-3" />
                    <span>Preview</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenderMode("source")}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium transition-colors",
                      renderMode === "source"
                        ? "bg-surface text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Code2 className="size-3" />
                    <span>Source</span>
                  </button>
                </div>

                <span className="font-mono text-[10px] text-muted-foreground">
                  TipTap editor & autosave arrive in Slice 03
                </span>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto">
                {activeFile.content.trim().length === 0 ? (
                  <div className="mx-auto flex w-full max-w-[68ch] flex-col gap-3 px-8 py-14 text-center">
                    <p className="font-serif text-xl text-foreground">Empty Markdown document</p>
                    <p className="text-xs text-muted-foreground">
                      Edit <code className="rounded bg-muted px-1 py-0.5 font-mono">{activeFile.path}</code> in any
                      external editor to see live filesystem reload over SSE.
                    </p>
                  </div>
                ) : renderMode === "source" ? (
                  <div className="mx-auto w-full max-w-4xl px-6 py-6 font-mono text-xs leading-relaxed">
                    <div className="overflow-x-auto rounded-md border border-border bg-surface/60 py-3">
                      {sourceLines.map((line, idx) => (
                        <div key={idx} className="flex px-4 hover:bg-surface-hover/40">
                          <span className="mr-4 w-8 shrink-0 text-right text-[11px] text-muted-foreground/60 select-none">
                            {idx + 1}
                          </span>
                          <span className="whitespace-pre-wrap break-words text-foreground">
                            {line.length > 0 ? line : " "}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <article className="mx-auto flex w-full max-w-[68ch] flex-col gap-4 px-8 py-10">
                    {blocks.map((block, idx) => {
                      if (block.type === "heading") {
                        const text = renderInlineMarkdown(block.lines[0] ?? "")
                        if (block.level === 1) {
                          return (
                            <h1
                              key={idx}
                              className="font-serif text-3xl font-medium leading-tight tracking-tight text-foreground"
                            >
                              {text}
                            </h1>
                          )
                        }
                        if (block.level === 2) {
                          return (
                            <h2
                              key={idx}
                              className="mt-4 border-b border-border/60 pb-1.5 font-serif text-2xl font-medium tracking-tight text-foreground"
                            >
                              {text}
                            </h2>
                          )
                        }
                        if (block.level === 3) {
                          return (
                            <h3 key={idx} className="mt-2 font-serif text-xl font-medium text-foreground">
                              {text}
                            </h3>
                          )
                        }
                        return (
                          <h4 key={idx} className="mt-1 text-base font-semibold text-foreground">
                            {text}
                          </h4>
                        )
                      }

                      if (block.type === "blockquote") {
                        return (
                          <blockquote
                            key={idx}
                            className="border-l-2 border-accent-warm/70 pl-4 font-serif text-base italic leading-relaxed text-muted-foreground"
                          >
                            {block.lines.map((line, lineIdx) => (
                              <p key={lineIdx}>{renderInlineMarkdown(line)}</p>
                            ))}
                          </blockquote>
                        )
                      }

                      if (block.type === "code") {
                        return (
                          <pre
                            key={idx}
                            className="overflow-x-auto rounded-md border border-border bg-surface px-4 py-3 font-mono text-xs leading-relaxed text-foreground"
                          >
                            <code>{block.lines.join("\n")}</code>
                          </pre>
                        )
                      }

                      if (block.type === "list") {
                        const ListTag = block.ordered ? "ol" : "ul"
                        return (
                          <ListTag
                            key={idx}
                            className={cn(
                              "space-y-1.5 pl-6 font-serif text-[17px] leading-relaxed text-foreground/90",
                              block.ordered ? "list-decimal" : "list-disc"
                            )}
                          >
                            {block.lines.map((itemLine, itemIdx) => (
                              <li key={itemIdx}>{renderInlineMarkdown(itemLine)}</li>
                            ))}
                          </ListTag>
                        )
                      }

                      if (block.type === "hr") {
                        return <hr key={idx} className="my-2 border-border" />
                      }

                      return (
                        <p key={idx} className="font-serif text-[17px] leading-[1.75] text-foreground/90">
                          {renderInlineMarkdown(block.lines.join(" "))}
                        </p>
                      )
                    })}
                  </article>
                )}
              </div>
            </>
          ) : (
            <div className="overflow-y-auto">
              <div className="mx-auto flex w-full max-w-[68ch] flex-col gap-5 px-8 py-12">
                <div className="flex items-center gap-2">
                  <Badge variant="muted">Draft View</Badge>
                  <span className="font-mono text-[11px] text-muted-foreground">Select a Markdown file to view</span>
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
