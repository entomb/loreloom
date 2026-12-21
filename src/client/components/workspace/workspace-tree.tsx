import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { DragEvent, FormEvent } from "react"
import {
  dragAndDropFeature,
  expandAllFeature,
  hotkeysCoreFeature,
  renamingFeature,
  selectionFeature,
  syncDataLoaderFeature,
} from "@headless-tree/core"
import type { DragTarget, ItemInstance } from "@headless-tree/core"
import { useTree } from "@headless-tree/react"
import {
  ChevronDown,
  ChevronRight,
  Copy,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  Pencil,
  Trash2,
} from "lucide-react"
import { isImageFilePath } from "@shared/domain-types"
import type { WorkspaceTreeNode } from "@shared/domain-types"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

const ROOT_ITEM_ID = "__workspace_root__"

interface TreeNodeRecord {
  id: string
  name: string
  kind: "folder" | "file"
  parentPath: string | null
  childrenIds: string[]
}

export interface PendingCreateRequest {
  kind: "file" | "folder"
  parentPath: string | null
}

export interface WorkspaceTreeProps {
  nodes: WorkspaceTreeNode[]
  activeFilePath: string | null
  collapseTrigger: number
  pendingCreate: PendingCreateRequest | null
  onCancelCreate: () => void
  onRequestCreateInFolder: (kind: "file" | "folder", folderPath: string) => void
  onSelectFile: (filePath: string) => Promise<void>
  onCreateFile: (filePath: string) => Promise<void>
  onCreateFolder: (folderPath: string) => Promise<void>
  onRenameEntry: (oldPath: string, newName: string) => Promise<void>
  onMoveEntry: (fromPath: string, targetFolderPath: string | null) => Promise<void>
  onDeleteEntry: (entryPath: string) => Promise<void>
  onDuplicateFile?: (filePath: string) => Promise<void>
  onSelectedFolderChange?: (folderPath: string | null) => void
}

function buildTreeIndex(nodes: WorkspaceTreeNode[]): Map<string, TreeNodeRecord> {
  const map = new Map<string, TreeNodeRecord>()
  const rootChildren: string[] = []

  const visit = (list: WorkspaceTreeNode[]): string[] => {
    const ids: string[] = []
    for (const node of list) {
      const childIds = node.kind === "folder" && node.children ? visit(node.children) : []
      map.set(node.path, {
        id: node.path,
        name: node.name,
        kind: node.kind,
        parentPath: node.parentPath,
        childrenIds: childIds,
      })
      ids.push(node.path)
    }
    return ids
  }

  rootChildren.push(...visit(nodes))
  map.set(ROOT_ITEM_ID, {
    id: ROOT_ITEM_ID,
    name: "Workspace",
    kind: "folder",
    parentPath: null,
    childrenIds: rootChildren,
  })
  return map
}

function getParentFolderForDrop(targetItem: ItemInstance<TreeNodeRecord>): string | null {
  const targetId = targetItem.getId()
  if (targetId === ROOT_ITEM_ID) {
    return null
  }
  const data = targetItem.getItemData()
  if (data.kind === "folder") {
    return data.id
  }
  return data.parentPath
}

function canMoveItemToFolder(item: ItemInstance<TreeNodeRecord>, targetFolder: string | null): boolean {
  const id = item.getId()
  if (id === ROOT_ITEM_ID) {
    return false
  }
  const data = item.getItemData()
  if (data.parentPath === targetFolder) {
    return false
  }
  if (data.kind === "folder" && targetFolder !== null) {
    if (targetFolder === id || targetFolder.startsWith(`${id}/`)) {
      return false
    }
  }
  return true
}

interface InlineCreateFormProps {
  request: PendingCreateRequest
  onCancel: () => void
  onCreateFile: (filePath: string) => Promise<void>
  onCreateFolder: (folderPath: string) => Promise<void>
}

function InlineCreateForm({ request, onCancel, onCreateFile, onCreateFolder }: InlineCreateFormProps) {
  const [createValue, setCreateValue] = useState("")
  const [createError, setCreateError] = useState<string | null>(null)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const rawName = createValue.trim().replace(/^\/+|\/+$/g, "")
    if (!rawName) {
      onCancel()
      return
    }

    const fullPath = request.parentPath ? `${request.parentPath}/${rawName}` : rawName
    try {
      setCreateError(null)
      await (request.kind === "file" ? onCreateFile(fullPath) : onCreateFolder(fullPath))
      setCreateValue("")
      onCancel()
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : "Unable to create entry")
    }
  }

  return (
    <form onSubmit={event => void handleSubmit(event)} className="border-b border-border bg-background/75 px-2.5 py-2">
      <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
        <span className="flex items-center gap-1 font-medium text-foreground">
          {request.kind === "file" ? (
            <FilePlus className="size-3 text-accent-warm" />
          ) : (
            <FolderPlus className="size-3 text-accent-warm" />
          )}
          <span>
            New {request.kind === "file" ? "Markdown file" : "folder"}
            {request.parentPath ? ` in ${request.parentPath}/` : " in root"}
          </span>
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <input
          autoFocus
          type="text"
          value={createValue}
          onChange={event => setCreateValue(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape") {
              event.stopPropagation()
              onCancel()
            }
          }}
          placeholder={request.kind === "file" ? "launch-post.md" : "research"}
          aria-label={request.kind === "file" ? "New file name" : "New folder name"}
          className="h-7 flex-1 rounded border border-accent-warm/60 bg-background px-2 font-mono text-sm text-foreground placeholder:text-foreground-subtle/50 focus:outline-none"
        />
        <Button type="submit" variant="default" size="xs">
          Add
        </Button>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {createError ? <p className="mt-1 text-xs text-destructive">{createError}</p> : null}
    </form>
  )
}

/**
 * Keyboard-navigable Explorer tree powered by @headless-tree/react with inline rename,
 * drag-and-drop moves between folders, inline create prompts, and safe delete confirmation.
 */
export function WorkspaceTree({
  nodes,
  activeFilePath,
  collapseTrigger,
  pendingCreate,
  onCancelCreate,
  onRequestCreateInFolder,
  onSelectFile,
  onCreateFile,
  onCreateFolder,
  onRenameEntry,
  onMoveEntry,
  onDeleteEntry,
  onDuplicateFile,
  onSelectedFolderChange,
}: WorkspaceTreeProps) {
  const indexMap = useMemo(() => buildTreeIndex(nodes), [nodes])

  const [deleteTarget, setDeleteTarget] = useState<TreeNodeRecord | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isRootDragOver, setIsRootDragOver] = useState(false)

  const handleRename = useCallback(
    (item: ItemInstance<TreeNodeRecord>, nextName: string) => {
      const id = item.getId()
      if (id === ROOT_ITEM_ID) {
        return
      }
      // Rejection is already surfaced in ExplorerPane's error banner by useWorkspace.
      void onRenameEntry(id, nextName).catch(() => {})
    },
    [onRenameEntry]
  )

  const handleDrop = useCallback(
    async (items: ItemInstance<TreeNodeRecord>[], target: DragTarget<TreeNodeRecord>) => {
      const destinationFolder = getParentFolderForDrop(target.item)
      for (const dragged of items) {
        if (!canMoveItemToFolder(dragged, destinationFolder)) {
          continue
        }
        try {
          await onMoveEntry(dragged.getId(), destinationFolder)
        } catch {
          // Stop batch on error; ExplorerPane displays the failure banner.
          break
        }
      }
    },
    [onMoveEntry]
  )

  const tree = useTree<TreeNodeRecord>({
    rootItemId: ROOT_ITEM_ID,
    dataLoader: {
      getItem: itemId =>
        indexMap.get(itemId) ?? {
          id: itemId,
          name: itemId,
          kind: "file",
          parentPath: null,
          childrenIds: [],
        },
      getChildren: itemId => indexMap.get(itemId)?.childrenIds ?? [],
    },
    getItemName: item => item.getItemData().name,
    isItemFolder: item => item.getItemData().kind === "folder",
    canRename: item => item.getId() !== ROOT_ITEM_ID,
    onRename: handleRename,
    canReorder: false,
    canDrag: items => items.length > 0 && items.every(item => item.getId() !== ROOT_ITEM_ID),
    canDrop: (items, target) => {
      const destinationFolder = getParentFolderForDrop(target.item)
      return items.length > 0 && items.every(item => canMoveItemToFolder(item, destinationFolder))
    },
    onDrop: handleDrop,
    onPrimaryAction: item => {
      const data = item.getItemData()
      if (data.kind === "folder") {
        // Folder expand/collapse is already handled by headless-tree's built-in onClick & arrow hotkeys.
        onSelectedFolderChange?.(data.id)
      } else {
        onSelectedFolderChange?.(data.parentPath)
        void onSelectFile(data.id)
      }
    },
    indent: 14,
    features: [
      syncDataLoaderFeature,
      selectionFeature,
      hotkeysCoreFeature,
      dragAndDropFeature,
      renamingFeature,
      expandAllFeature,
    ],
  })

  // Rebuild @headless-tree internal node cache whenever filesystem state updates.
  useEffect(() => {
    if (indexMap.size > 0) {
      tree.rebuildTree()
    }
  }, [indexMap, tree])

  // Expand ancestor folders when an active file is restored or created in a nested folder.
  useEffect(() => {
    if (!activeFilePath || !indexMap.has(activeFilePath)) {
      return
    }
    const parts = activeFilePath.split("/")
    if (parts.length <= 1) {
      return
    }
    let prefix = ""
    for (let index = 0; index < parts.length - 1; index += 1) {
      const segment = parts[index]
      if (!segment) {
        continue
      }
      prefix = prefix ? `${prefix}/${segment}` : segment
      const folderItem = tree.getItemInstance(prefix)
      if (folderItem && !folderItem.isExpanded()) {
        folderItem.expand()
      }
    }
  }, [activeFilePath, indexMap, tree])

  // Collapse all folders when the Explorer toolbar collapse action fires.
  const prevCollapseTriggerRef = useRef(collapseTrigger)
  useEffect(() => {
    if (collapseTrigger !== prevCollapseTriggerRef.current) {
      prevCollapseTriggerRef.current = collapseTrigger
      tree.collapseAll()
    }
  }, [collapseTrigger, tree])

  // Expand target parent folder when starting an inline create inside a collapsed folder.
  useEffect(() => {
    if (!pendingCreate?.parentPath) {
      return
    }
    const folderItem = tree.getItemInstance(pendingCreate.parentPath)
    if (folderItem && !folderItem.isExpanded()) {
      folderItem.expand()
    }
  }, [pendingCreate, tree])

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget) {
      return
    }
    setIsDeleting(true)
    try {
      await onDeleteEntry(deleteTarget.id)
    } catch {
      // Error is captured in ExplorerPane's banner; close the confirmation dialog cleanly.
    } finally {
      setDeleteTarget(null)
      setIsDeleting(false)
    }
  }

  // Dedicated root drop zone lets writers drag nested entries back to workspace root.
  const handleRootDragOver = (event: DragEvent<HTMLDivElement>): void => {
    const draggedItems = tree.getState().dnd?.draggedItems
    if (!draggedItems || draggedItems.length === 0) {
      return
    }
    if (draggedItems.some(item => item.getItemData().parentPath !== null)) {
      event.preventDefault()
      setIsRootDragOver(true)
    }
  }

  const handleRootDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
    event.preventDefault()
    setIsRootDragOver(false)
    const draggedItems = tree.getState().dnd?.draggedItems
    if (!draggedItems || draggedItems.length === 0) {
      return
    }
    for (const dragged of draggedItems) {
      if (canMoveItemToFolder(dragged, null)) {
        try {
          await onMoveEntry(dragged.getId(), null)
        } catch {
          // Stop batch on error; ExplorerPane displays the failure banner.
          break
        }
      }
    }
  }

  const items = tree.getItems()

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {pendingCreate ? (
        <InlineCreateForm
          key={`${pendingCreate.kind}:${pendingCreate.parentPath ?? ""}`}
          request={pendingCreate}
          onCancel={onCancelCreate}
          onCreateFile={onCreateFile}
          onCreateFolder={onCreateFolder}
        />
      ) : null}

      <div
        {...tree.getContainerProps("Workspace files")}
        className="flex-1 overflow-y-auto px-1.5 py-1.5 focus:outline-none"
      >
        {items.length === 0 ? (
          <div className="px-3 py-6 text-center text-sm text-foreground-subtle/65">No files yet.</div>
        ) : (
          items.map(item => {
            const data = item.getItemData()
            const isFolder = item.isFolder()
            const isExpanded = item.isExpanded()
            const isImage = !isFolder && isImageFilePath(data.id)
            const isActiveFile = !isFolder && activeFilePath === data.id
            const isRenaming = item.isRenaming()
            const isDropTarget = item.isDragTarget() && isFolder
            const level = item.getItemMeta().level
            const itemProps = item.getProps()

            return (
              <div
                key={item.getKey()}
                {...itemProps}
                style={{ paddingLeft: `${level * 14 + 8}px` }}
                className={cn(
                  "group relative flex h-7 cursor-pointer items-center justify-between gap-1.5 rounded-sm pr-1.5 text-sm transition-colors outline-none",
                  isActiveFile
                    ? "bg-accent-warm-soft/75 font-medium text-foreground"
                    : item.isFocused()
                      ? "bg-surface-hover/80 text-foreground"
                      : "text-foreground/85 hover:bg-surface-hover/60 hover:text-foreground",
                  isDropTarget && "bg-accent-warm-soft ring-1 ring-accent-warm"
                )}
              >
                {isActiveFile ? (
                  <span aria-hidden="true" className="absolute inset-y-1 left-0 w-0.5 rounded-full bg-accent-warm" />
                ) : null}

                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  {isFolder ? (
                    <>
                      <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
                        {isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                      </span>
                      {isExpanded ? (
                        <FolderOpen className="size-3.5 shrink-0 text-accent-warm" />
                      ) : (
                        <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                    </>
                  ) : (
                    <>
                      <span className="size-3.5 shrink-0" />
                      {isImage ? (
                        <ImageIcon
                          className={cn(
                            "size-3.5 shrink-0",
                            isActiveFile ? "text-accent-warm" : "text-muted-foreground"
                          )}
                        />
                      ) : (
                        <FileText
                          className={cn(
                            "size-3.5 shrink-0",
                            isActiveFile ? "text-accent-warm" : "text-muted-foreground"
                          )}
                        />
                      )}
                    </>
                  )}

                  {isRenaming ? (
                    <input
                      {...item.getRenameInputProps()}
                      onClick={event => event.stopPropagation()}
                      onDoubleClick={event => event.stopPropagation()}
                      className="h-5 min-w-0 flex-1 rounded border border-accent-warm bg-background px-1.5 font-mono text-xs text-foreground focus:outline-none"
                    />
                  ) : (
                    <span className="truncate">{data.name}</span>
                  )}
                </div>

                {!isRenaming ? (
                  <div
                    className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                    onClick={event => event.stopPropagation()}
                  >
                    {isFolder ? (
                      <button
                        type="button"
                        title={`New file in ${data.name}`}
                        aria-label={`New file in ${data.name}`}
                        onClick={() => onRequestCreateInFolder("file", data.id)}
                        className="rounded p-0.5 text-muted-foreground hover:bg-surface hover:text-foreground"
                      >
                        <FilePlus className="size-3" />
                      </button>
                    ) : onDuplicateFile && !isImage ? (
                      <button
                        type="button"
                        title={`Duplicate ${data.name}`}
                        aria-label={`Duplicate ${data.name}`}
                        onClick={() => void onDuplicateFile(data.id)}
                        className="rounded p-0.5 text-muted-foreground hover:bg-surface hover:text-foreground"
                      >
                        <Copy className="size-3" />
                      </button>
                    ) : null}

                    <button
                      type="button"
                      title={`Rename ${data.name} (F2)`}
                      aria-label={`Rename ${data.name}`}
                      onClick={() => item.startRenaming()}
                      className="rounded p-0.5 text-muted-foreground hover:bg-surface hover:text-foreground"
                    >
                      <Pencil className="size-3" />
                    </button>

                    <button
                      type="button"
                      title={`Delete ${data.name}`}
                      aria-label={`Delete ${data.name}`}
                      onClick={() => setDeleteTarget(data)}
                      className="rounded p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })
        )}

        {/* Root Drop Zone for moving nested files/folders back to the workspace root */}
        <div
          onDragOver={handleRootDragOver}
          onDragLeave={() => setIsRootDragOver(false)}
          onDrop={event => void handleRootDrop(event)}
          className={cn(
            "mt-2 flex min-h-8 items-center justify-center rounded-sm border border-dashed border-transparent px-2 text-xs text-foreground-subtle/65 transition-colors",
            isRootDragOver && "border-accent-warm bg-accent-warm-soft/50 text-foreground"
          )}
        >
          {isRootDragOver ? "Drop to move to root" : null}
        </div>
      </div>

      {/* Permanent Delete Confirmation Dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={open => {
          if (!open) {
            setDeleteTarget(null)
          }
        }}
      >
        <DialogContent className="max-w-sm p-0" aria-label="Confirm delete">
          <div className="px-5 pt-5 pb-4">
            <DialogTitle className="text-base font-semibold text-foreground">Delete permanently?</DialogTitle>
            <DialogDescription className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">{deleteTarget?.id}</code>{" "}
              will be permanently deleted from disk.
            </DialogDescription>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border bg-panel/50 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={isDeleting}
              onClick={() => void handleConfirmDelete()}
              className="bg-destructive text-destructive-foreground hover:opacity-90"
            >
              {isDeleting ? "Deleting..." : "Delete"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
