import { useState } from "react"
import {
  AlertCircle,
  BookMarked,
  ChevronsDownUp,
  Clock,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Loader2,
  PanelLeftClose,
  X,
} from "lucide-react"
import type { RecentWorkspace, WorkspaceInfo, WorkspaceTreeNode } from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { Tooltip } from "@/components/ui/tooltip"
import { WorkspaceTree } from "@/components/workspace-tree"
import type { PendingCreateRequest } from "@/components/workspace-tree"

export interface ExplorerPaneProps {
  workspace: WorkspaceInfo | null
  tree: WorkspaceTreeNode[]
  recents: RecentWorkspace[]
  activeFilePath: string | null
  isLoadingWorkspace: boolean
  error: string | null
  onClearError: () => void
  onCollapse: () => void
  onOpenWorkspacePicker: () => void
  onOpenRecentWorkspace: (dirPath: string) => Promise<void>
  onSelectFile: (filePath: string) => Promise<void>
  onCreateFile: (filePath: string) => Promise<void>
  onCreateFolder: (folderPath: string) => Promise<void>
  onRenameEntry: (oldPath: string, newName: string) => Promise<void>
  onMoveEntry: (fromPath: string, targetFolderPath: string | null) => Promise<void>
  onDeleteEntry: (entryPath: string) => Promise<void>
}

/** Left IDE sidebar housing the local folder explorer and per-article attached context. */
export function ExplorerPane({
  workspace,
  tree,
  recents,
  activeFilePath,
  isLoadingWorkspace,
  error,
  onClearError,
  onCollapse,
  onOpenWorkspacePicker,
  onOpenRecentWorkspace,
  onSelectFile,
  onCreateFile,
  onCreateFolder,
  onRenameEntry,
  onMoveEntry,
  onDeleteEntry,
}: ExplorerPaneProps) {
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null)
  const [pendingCreate, setPendingCreate] = useState<PendingCreateRequest | null>(null)
  const [collapseTrigger, setCollapseTrigger] = useState(0)

  const handleRequestCreate = (kind: "file" | "folder", folderPath?: string | null): void => {
    const targetParent = folderPath !== undefined ? folderPath : selectedFolder
    setPendingCreate({ kind, parentPath: targetParent })
  }

  return (
    <aside className="flex h-full flex-col bg-panel text-foreground select-none">
      {/* Explorer Header */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-border px-2.5">
        <span className="truncate pl-0.5 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
          {workspace ? workspace.name : "Explorer"}
        </span>

        <div className="flex items-center gap-0.5">
          {workspace ? (
            <>
              <Tooltip content="New Markdown File" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="New Markdown file"
                  onClick={() => handleRequestCreate("file")}
                >
                  <FilePlus className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="New Folder" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="New folder"
                  onClick={() => handleRequestCreate("folder")}
                >
                  <FolderPlus className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Collapse All Folders" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Collapse all folders"
                  onClick={() => setCollapseTrigger(count => count + 1)}
                >
                  <ChevronsDownUp className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Switch Workspace Folder (⌘O)" side="bottom">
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
          className="flex items-start justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
        >
          <span className="flex items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="leading-snug">{error}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={onClearError}
            className="shrink-0 rounded p-0.5 hover:bg-destructive/15"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      {/* Tree or Empty Workspace State */}
      <div className="flex min-h-0 flex-1 flex-col">
        {isLoadingWorkspace && !workspace ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span>Loading workspace...</span>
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
            onCreateFolder={onCreateFolder}
            onRenameEntry={onRenameEntry}
            onMoveEntry={onMoveEntry}
            onDeleteEntry={onDeleteEntry}
            onSelectedFolderChange={setSelectedFolder}
          />
        ) : (
          <div className="flex-1 overflow-y-auto p-3">
            <div className="rounded-md border border-dashed border-border-strong bg-background/50 p-3.5">
              <div className="mb-2 flex items-center gap-2 text-xs font-medium text-foreground">
                <FolderOpen className="size-3.5 text-accent-warm" />
                <span>No folder open</span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Open any local folder of plain{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">.md</code> files.
                Loreloom keeps studio metadata inside{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">.loreloom/</code>.
              </p>
              <div className="mt-3">
                <Button variant="default" size="sm" className="w-full" onClick={onOpenWorkspacePicker}>
                  <FolderOpen className="size-3.5" />
                  <span>Open Workspace Folder</span>
                </Button>
              </div>
            </div>

            {recents.length > 0 ? (
              <div className="mt-4 space-y-1.5">
                <div className="flex items-center gap-1.5 text-[10px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                  <Clock className="size-3" />
                  <span>Recent</span>
                </div>
                <div className="space-y-1">
                  {recents.slice(0, 5).map(recent => (
                    <button
                      key={recent.path}
                      type="button"
                      onClick={() => void onOpenRecentWorkspace(recent.path).catch(() => {})}
                      className="flex w-full flex-col rounded-md border border-transparent px-2 py-1.5 text-left transition-colors hover:border-border hover:bg-surface-hover"
                    >
                      <span className="truncate text-xs font-medium text-foreground">{recent.name}</span>
                      <span className="truncate font-mono text-[10px] text-muted-foreground">{recent.path}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        )}

        {/* Attached Context Panel Placeholder (Slice 03) */}
        <div className="shrink-0 px-3 pb-3 pt-2">
          <Separator className="mb-2.5" />
          <div className="mb-1.5 flex items-center justify-between">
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
