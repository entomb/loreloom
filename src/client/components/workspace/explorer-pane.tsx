import { useState } from "react"
import {
  AlertCircle,
  ChevronsDownUp,
  Clock,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Loader2,
  PanelLeftClose,
  X,
} from "lucide-react"
import { ContextPanel } from "@/components/workspace/context-panel"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import { WorkspaceTree } from "@/components/workspace/workspace-tree"
import type { PendingCreateRequest } from "@/components/workspace/workspace-tree"
import { useArticleBlueprint } from "@/context/article-session-context"
import { useStudioSettings } from "@/context/studio-settings-context"
import { useWorkspaceContext } from "@/context/workspace-context"
import { useLoreloomApi } from "@/lib/api-context"
import { abbreviateHomePath } from "@/lib/studio-format"
import type { WorkspaceTreeNode } from "@shared/domain-types"

function collectTreePaths(nodes: WorkspaceTreeNode[], out = new Set<string>()): Set<string> {
  for (const node of nodes) {
    out.add(node.path.toLowerCase())
    if (node.children) {
      collectTreePaths(node.children, out)
    }
  }
  return out
}

function suggestDuplicateFilePath(filePath: string, existingLowerPaths: ReadonlySet<string>): string {
  const slashIdx = filePath.lastIndexOf("/")
  const dir = slashIdx === -1 ? "" : filePath.slice(0, slashIdx + 1)
  const fileName = slashIdx === -1 ? filePath : filePath.slice(slashIdx + 1)
  const extMatch = /\.(md|markdown)$/i.exec(fileName)
  const ext = extMatch?.[0] ?? ".md"
  const stem = extMatch ? fileName.slice(0, -ext.length) : fileName

  let candidate = `${dir}${stem}-copy${ext}`
  let counter = 2
  while (existingLowerPaths.has(candidate.toLowerCase())) {
    candidate = `${dir}${stem}-copy-${counter}${ext}`
    counter += 1
  }
  return candidate
}

export interface ExplorerPaneProps {
  onCollapse: () => void
  onOpenWorkspacePicker: () => void
  onSelectFile: (filePath: string) => Promise<void>
  onCreateFile: (filePath: string) => Promise<void>
}

/** Left IDE sidebar housing the local folder explorer and per-article attached context. */
export function ExplorerPane({ onCollapse, onOpenWorkspacePicker, onSelectFile, onCreateFile }: ExplorerPaneProps) {
  const api = useLoreloomApi()
  const { health } = useStudioSettings()
  const {
    workspace,
    tree,
    recents,
    activeFilePath,
    documentSession,
    isLoadingWorkspace,
    error,
    clearError,
    openWorkspace,
    createFile,
    createFolder,
    renameEntry,
    moveEntry,
    deleteEntry,
    showToast,
  } = useWorkspaceContext()
  const {
    article,
    isLoading: isLoadingArticle,
    isSaving: isSavingArticle,
    error: articleError,
    clearError: clearArticleError,
    updateContextPaths,
  } = useArticleBlueprint()

  const [selectedFolder, setSelectedFolder] = useState<string | null>(null)
  const [pendingCreate, setPendingCreate] = useState<PendingCreateRequest | null>(null)
  const [collapseTrigger, setCollapseTrigger] = useState(0)

  const handleRequestCreate = (kind: "file" | "folder", folderPath?: string | null): void => {
    const targetParent = folderPath !== undefined ? folderPath : selectedFolder
    setPendingCreate({ kind, parentPath: targetParent })
  }

  const handleDuplicateFile = async (filePath: string): Promise<void> => {
    try {
      const snap = documentSession.getSnapshot()
      let content = ""
      if (snap.key && activeFilePath === filePath) {
        content = snap.draftContent
      } else {
        const loaded = await api.readFile(filePath)
        content = loaded.content
      }
      const copyPath = suggestDuplicateFilePath(filePath, collectTreePaths(tree))
      await createFile(copyPath, content)
      showToast(`Created ${copyPath}`)
    } catch (duplicateError) {
      showToast(duplicateError instanceof Error ? duplicateError.message : "Could not duplicate file")
    }
  }

  return (
    <aside className="flex h-full flex-col bg-panel text-foreground select-none">
      {/* Explorer Header */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-border/60 px-2.5">
        <span className="truncate pl-0.5 text-xs font-semibold tracking-[0.08em] text-muted-foreground/85 uppercase">
          {workspace ? workspace.name : "Explorer"}
        </span>

        <div className="flex items-center gap-0.5 text-muted-foreground/75">
          {workspace ? (
            <>
              <Tooltip content="New file" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="New Markdown file"
                  onClick={() => handleRequestCreate("file")}
                >
                  <FilePlus className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="New folder" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="New folder"
                  onClick={() => handleRequestCreate("folder")}
                >
                  <FolderPlus className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Collapse folders" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Collapse all folders"
                  onClick={() => setCollapseTrigger(count => count + 1)}
                >
                  <ChevronsDownUp className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Switch folder (⌘O)" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Switch workspace folder"
                  onClick={onOpenWorkspacePicker}
                >
                  <FolderOpen className="size-3.5" />
                </Button>
              </Tooltip>
            </>
          ) : null}

          <Tooltip content="Hide Explorer (⌘B)" side="right">
            <Button variant="ghost" size="icon-sm" aria-label="Hide Explorer sidebar" onClick={onCollapse}>
              <PanelLeftClose className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Dismissible Inline Error Banner */}
      {error ? (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
        >
          <span className="flex items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="leading-snug">{error}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={clearError}
            className="shrink-0 rounded p-0.5 hover:bg-destructive/15"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      {/* Tree or Empty Workspace State */}
      <div className="flex min-h-0 flex-1 flex-col">
        {isLoadingWorkspace && !workspace ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-foreground-subtle/65">
            <Loader2 className="size-3.5 animate-spin" />
            <span>Loading...</span>
          </div>
        ) : workspace ? (
          <WorkspaceTree
            nodes={tree}
            activeFilePath={activeFilePath}
            collapseTrigger={collapseTrigger}
            pendingCreate={pendingCreate}
            onCancelCreate={() => setPendingCreate(null)}
            onRequestCreateInFolder={(kind, folderPath) => handleRequestCreate(kind, folderPath)}
            onSelectFile={onSelectFile}
            onCreateFile={onCreateFile}
            onCreateFolder={createFolder}
            onRenameEntry={renameEntry}
            onMoveEntry={moveEntry}
            onDeleteEntry={deleteEntry}
            onDuplicateFile={handleDuplicateFile}
            onSelectedFolderChange={setSelectedFolder}
          />
        ) : (
          <div className="flex-1 overflow-y-auto p-3">
            <div className="rounded-md border border-dashed border-border-strong bg-background/50 p-3.5">
              <div className="mb-1.5 flex items-center gap-2 text-sm font-medium text-foreground-muted">
                <FolderOpen className="size-3.5 text-accent-warm" />
                <span>No folder open</span>
              </div>
              <p className="text-sm leading-relaxed text-foreground-subtle/65">
                Open a Markdown file or folder to get started.
              </p>
              <div className="mt-3">
                <Button variant="default" size="sm" className="w-full" onClick={onOpenWorkspacePicker}>
                  <FolderOpen className="size-3.5" />
                  <span>Open file or folder</span>
                </Button>
              </div>
            </div>

            {recents.length > 0 ? (
              <div className="mt-4 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                  <Clock className="size-3" />
                  <span>Recent</span>
                </div>
                <div className="space-y-1">
                  {recents.slice(0, 5).map(recent => (
                    <button
                      key={recent.path}
                      type="button"
                      onClick={() => void openWorkspace(recent.path).catch(() => {})}
                      className="flex w-full flex-col rounded-md border border-transparent px-2 py-1.5 text-left transition-colors hover:border-border hover:bg-surface-hover"
                    >
                      <span className="truncate text-sm font-medium text-foreground">{recent.name}</span>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {abbreviateHomePath(recent.path, health?.homePath)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        )}

        {/* Attached Context Panel (initialized workspaces only) */}
        {workspace?.initialized ? (
          <ContextPanel
            activeFilePath={activeFilePath}
            tree={tree}
            article={article}
            isLoading={isLoadingArticle}
            isSaving={isSavingArticle}
            error={articleError}
            onClearError={clearArticleError}
            onUpdateContextPaths={updateContextPaths}
          />
        ) : null}
      </div>
    </aside>
  )
}
