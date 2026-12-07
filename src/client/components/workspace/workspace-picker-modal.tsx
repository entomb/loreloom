import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { FormEvent, MutableRefObject } from "react"
import { ArrowUp, Check, Clock, FileText, Folder, FolderOpen, Home, Loader2, Search, Sparkles, X } from "lucide-react"
import type { DirectoryBrowseResponse } from "@shared/api-contracts"
import type { RecentWorkspace, WorkspaceInfo } from "@shared/domain-types"
import { BackendSwitcher } from "@/components/shell/backend-switcher"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { DesktopBackendController } from "@/hooks/use-desktop-backend"
import type { LoreloomTransport } from "@/lib/api"
import { useLoreloomApi } from "@/lib/api-context"
import { abbreviateHomePath } from "@/lib/studio-format"
import { cn } from "@/lib/utils"

function abortControllerRef(ref: MutableRefObject<AbortController | null>): void {
  ref.current?.abort()
}

interface ExecuteDirectoryBrowseParams {
  api: LoreloomTransport
  targetPath?: string
  browseAbortRef: MutableRefObject<AbortController | null>
  browseSeqRef: MutableRefObject<number>
  isMountedRef: MutableRefObject<boolean>
  onLoaded: (response: DirectoryBrowseResponse) => void
  onError: (message: string) => void
  onSettled: () => void
}

function executeDirectoryBrowse({
  api,
  targetPath,
  browseAbortRef,
  browseSeqRef,
  isMountedRef,
  onLoaded,
  onError,
  onSettled,
}: ExecuteDirectoryBrowseParams): { controller: AbortController; promise: Promise<void> } {
  browseAbortRef.current?.abort()
  const controller = new AbortController()
  browseAbortRef.current = controller
  const seq = ++browseSeqRef.current
  const promise = (async () => {
    try {
      const response = await api.browseDirectory(targetPath, controller.signal)
      if (!isMountedRef.current || controller.signal.aborted || seq !== browseSeqRef.current) {
        return
      }
      onLoaded(response)
    } catch (browseError) {
      if (!isMountedRef.current || controller.signal.aborted || seq !== browseSeqRef.current) {
        return
      }
      onError(browseError instanceof Error ? browseError.message : "Unable to read directory")
    } finally {
      if (isMountedRef.current && seq === browseSeqRef.current) {
        onSettled()
      }
    }
  })()
  return { controller, promise }
}

export interface OpenTargetSelection {
  workspacePath: string
  relativeFilePath: string | null
}

export interface WorkspacePickerModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentWorkspace: WorkspaceInfo | null
  recents: RecentWorkspace[]
  onOpenWorkspace: (dirPath: string) => Promise<void>
  onOpenTarget?: (target: OpenTargetSelection) => Promise<void>
  desktopBackend?: DesktopBackendController
}

function formatRecentTime(isoTimestamp: string): string {
  const timestamp = Date.parse(isoTimestamp)
  if (Number.isNaN(timestamp)) {
    return ""
  }
  const diffSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSeconds < 60) {
    return "just now"
  }
  const diffMinutes = Math.floor(diffSeconds / 60)
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`
  }
  const diffHours = Math.floor(diffMinutes / 60)
  if (diffHours < 24) {
    return `${diffHours}h ago`
  }
  const diffDays = Math.floor(diffHours / 24)
  return `${diffDays}d ago`
}

interface WorkspacePickerBodyProps {
  currentWorkspace: WorkspaceInfo | null
  recents: RecentWorkspace[]
  onClose: () => void
  onOpenWorkspace: (dirPath: string) => Promise<void>
  onOpenTarget?: (target: OpenTargetSelection) => Promise<void>
  desktopBackend?: DesktopBackendController
}

function WorkspacePickerBody({
  currentWorkspace,
  recents,
  onClose,
  onOpenWorkspace,
  onOpenTarget,
  desktopBackend,
}: WorkspacePickerBodyProps) {
  const api = useLoreloomApi()
  const hasNativeDialogs = Boolean(desktopBackend?.isElectron && desktopBackend.backendState?.target.kind === "local")
  const [recentFilter, setRecentFilter] = useState("")
  const [pathInput, setPathInput] = useState(currentWorkspace?.path ?? "")
  const [browseData, setBrowseData] = useState<DirectoryBrowseResponse | null>(null)
  const [isBrowsing, setIsBrowsing] = useState(true)
  const [isOpening, setIsOpening] = useState(false)
  const [isPickingOsDialog, setIsPickingOsDialog] = useState<"file" | "folder" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const displayedError = error ?? desktopBackend?.switchError ?? null

  const browseSeqRef = useRef(0)
  const browseAbortRef = useRef<AbortController | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      browseSeqRef.current += 1
      abortControllerRef(browseAbortRef)
    }
  }, [])

  const handleBrowseLoaded = useCallback((response: DirectoryBrowseResponse): void => {
    setBrowseData(response)
    setPathInput(response.currentPath)
    setError(null)
  }, [])

  const handleBrowseSettled = useCallback((): void => {
    setIsBrowsing(false)
  }, [])

  const loadDirectory = useCallback(
    async (targetPath?: string): Promise<void> => {
      setIsBrowsing(true)
      setError(null)
      await executeDirectoryBrowse({
        api,
        targetPath,
        browseAbortRef,
        browseSeqRef,
        isMountedRef,
        onLoaded: handleBrowseLoaded,
        onError: setError,
        onSettled: handleBrowseSettled,
      }).promise
    },
    [api, handleBrowseLoaded, handleBrowseSettled]
  )

  useEffect(() => {
    const { controller } = executeDirectoryBrowse({
      api,
      targetPath: currentWorkspace?.path,
      browseAbortRef,
      browseSeqRef,
      isMountedRef,
      onLoaded: handleBrowseLoaded,
      onError: setError,
      onSettled: handleBrowseSettled,
    })
    return () => {
      controller.abort()
    }
  }, [api, currentWorkspace?.path, handleBrowseLoaded, handleBrowseSettled])

  const openResolvedSelection = useCallback(
    async (selection: OpenTargetSelection): Promise<void> => {
      if (onOpenTarget) {
        await onOpenTarget(selection)
        return
      }
      await onOpenWorkspace(selection.workspacePath)
    },
    [onOpenTarget, onOpenWorkspace]
  )

  const handleOpenFolder = useCallback(
    async (dirPath: string): Promise<void> => {
      const trimmed = dirPath.trim()
      if (!trimmed) {
        setError("Enter or select a folder or Markdown file path.")
        return
      }
      setIsOpening(true)
      setError(null)
      try {
        await openResolvedSelection({ workspacePath: trimmed, relativeFilePath: null })
        onClose()
      } catch (openError) {
        setError(openError instanceof Error ? openError.message : "Unable to open folder")
      } finally {
        setIsOpening(false)
      }
    },
    [onClose, openResolvedSelection]
  )

  const handleOpenPathInput = useCallback(
    async (targetPath: string): Promise<void> => {
      const trimmed = targetPath.trim()
      if (!trimmed) {
        setError("Enter or select a folder or Markdown file path.")
        return
      }
      setIsOpening(true)
      setError(null)
      try {
        if (onOpenTarget) {
          const resolved = await api.resolveTarget(trimmed)
          await openResolvedSelection(resolved)
        } else {
          await onOpenWorkspace(trimmed)
        }
        onClose()
      } catch (openError) {
        setError(openError instanceof Error ? openError.message : "Unable to open path")
      } finally {
        setIsOpening(false)
      }
    },
    [api, onClose, onOpenTarget, onOpenWorkspace, openResolvedSelection]
  )

  const handleSubmitPath = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = pathInput.trim()
    if (!trimmed) {
      setError("Enter or select a folder path.")
      return
    }
    // Navigate the browser to the typed/pasted directory first instead of immediately opening it.
    const targetDir = /\.(md|markdown)$/i.test(trimmed) ? trimmed.replace(/[\\/][^\\/]+$/, "") || "/" : trimmed
    void loadDirectory(targetDir)
  }

  const handlePickOsFolder = useCallback(async (): Promise<void> => {
    if (!desktopBackend) {
      return
    }
    setIsPickingOsDialog("folder")
    setError(null)
    try {
      const selectedPath = await desktopBackend.pickFolder()
      if (selectedPath) {
        await handleOpenFolder(selectedPath)
      }
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : "Unable to open OS folder picker")
    } finally {
      setIsPickingOsDialog(null)
    }
  }, [desktopBackend, handleOpenFolder])

  const handlePickOsFile = useCallback(async (): Promise<void> => {
    if (!desktopBackend) {
      return
    }
    setIsPickingOsDialog("file")
    setError(null)
    try {
      const target = await desktopBackend.pickFile()
      if (target) {
        setIsOpening(true)
        await openResolvedSelection({
          workspacePath: target.workspacePath,
          relativeFilePath: target.relativeFilePath,
        })
        onClose()
      }
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : "Unable to open OS file picker")
    } finally {
      setIsOpening(false)
      setIsPickingOsDialog(null)
    }
  }, [desktopBackend, onClose, openResolvedSelection])

  const filteredRecents = useMemo(() => {
    const query = recentFilter.trim().toLowerCase()
    if (!query) {
      return recents
    }
    return recents.filter(item => item.name.toLowerCase().includes(query) || item.path.toLowerCase().includes(query))
  }, [recentFilter, recents])

  const busy = isOpening || isPickingOsDialog !== null || Boolean(desktopBackend?.isSwitching)
  const browseFiles = browseData?.files ?? []

  return (
    <div className="flex flex-col">
      {displayedError ? (
        <div
          role="alert"
          className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive"
        >
          {displayedError}
        </div>
      ) : null}

      {/* Two-Column Layout: Folder Browser + Actions (Left / Top) | Full-Height Recent (Right / Bottom) */}
      <div className="grid grid-cols-1 md:h-[27rem] md:grid-cols-[minmax(0,1fr)_19rem]">
        {/* Left Main Pane: Current Folder Browser + Open/Cancel Actions */}
        <div className="flex min-h-0 min-w-0 flex-col">
          <form
            onSubmit={handleSubmitPath}
            className="flex items-center gap-1.5 border-b border-border/70 bg-panel/55 px-3.5 py-2.5"
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Home directory"
              disabled={!browseData?.homePath || isBrowsing}
              onClick={() => {
                if (browseData?.homePath) {
                  void loadDirectory(browseData.homePath)
                }
              }}
            >
              <Home className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Parent directory"
              disabled={!browseData?.parentPath || isBrowsing}
              onClick={() => {
                if (browseData?.parentPath) {
                  void loadDirectory(browseData.parentPath)
                }
              }}
            >
              <ArrowUp className="size-3.5" />
            </Button>
            <input
              type="text"
              value={pathInput}
              onChange={event => setPathInput(event.target.value)}
              placeholder="/path/to/folder (Enter to browse)"
              aria-label="Folder or Markdown file path"
              className="h-7 min-w-0 flex-1 rounded-md border border-border-strong bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-foreground-subtle/50 focus:border-accent-warm focus:outline-none"
            />
            <Button type="submit" variant="secondary" size="xs" disabled={isBrowsing || !pathInput.trim()}>
              {isBrowsing ? <Loader2 className="size-3 animate-spin" /> : null}
              <span>Go</span>
            </Button>
          </form>

          <div className="h-72 min-h-0 flex-1 overflow-y-auto bg-background/50 p-2 md:h-auto">
            {isBrowsing ? (
              <div className="flex h-full items-center justify-center gap-2 text-sm text-foreground-subtle/65">
                <Loader2 className="size-3.5 animate-spin" />
                <span>Loading…</span>
              </div>
            ) : browseData && (browseData.directories.length > 0 || browseFiles.length > 0) ? (
              <ul className="space-y-0.5">
                {browseData.directories.map(dir => {
                  const isCurrent = currentWorkspace?.path === dir.path
                  return (
                    <li
                      key={dir.path}
                      className="group flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors hover:bg-surface-hover"
                    >
                      <button
                        type="button"
                        onClick={() => void loadDirectory(dir.path)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <Folder
                          className={cn(
                            "size-3.5 shrink-0",
                            dir.isWorkspace ? "text-accent-warm" : "text-muted-foreground"
                          )}
                        />
                        <span className="truncate text-foreground">{dir.name}</span>
                        {dir.isWorkspace ? (
                          <Badge variant="warm" className="shrink-0 px-1.5 py-0 font-mono text-xs">
                            <Sparkles className="mr-0.5 size-2.5" />
                            Loreloom
                          </Badge>
                        ) : null}
                        {isCurrent ? (
                          <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-xs text-status-ok">
                            <Check className="size-3" />
                            Open
                          </span>
                        ) : null}
                      </button>

                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleOpenFolder(dir.path)}
                        className="h-5 px-2 text-xs opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                      >
                        Open
                      </Button>
                    </li>
                  )
                })}
                {browseFiles.map(file => (
                  <li
                    key={file.path}
                    className="group flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors hover:bg-surface-hover"
                  >
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleOpenPathInput(file.path)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate text-foreground">{file.name}</span>
                    </button>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
                      Open file
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-foreground-subtle/65">
                No subfolders or Markdown files here.
              </div>
            )}
          </div>

          {/* Left-Pane Footer: Cancel (left) + Optional Native OS Dialogs + Open Current Folder (right) */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-panel/60 px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              {hasNativeDialogs ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy}
                    onClick={() => void handlePickOsFile()}
                  >
                    {isPickingOsDialog === "file" ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <FileText className="size-3" />
                    )}
                    <span>Open File…</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy}
                    onClick={() => void handlePickOsFolder()}
                  >
                    {isPickingOsDialog === "folder" ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <FolderOpen className="size-3" />
                    )}
                    <span>Open Folder…</span>
                  </Button>
                </>
              ) : null}
            </div>

            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={!browseData?.currentPath || busy}
              onClick={() => {
                if (browseData?.currentPath) {
                  void handleOpenFolder(browseData.currentPath)
                }
              }}
            >
              {isOpening ? <Loader2 className="size-3.5 animate-spin" /> : <FolderOpen className="size-3.5" />}
              <span>Open Current Folder</span>
            </Button>
          </div>
        </div>

        {/* Right Sidebar: Full-Height Recent Workspaces */}
        <aside className="flex min-h-0 min-w-0 flex-col border-t border-border/70 bg-panel/35 md:border-t-0 md:border-l">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold tracking-[0.07em] text-muted-foreground uppercase">
              <Clock className="size-3" />
              <span>Recent</span>
            </div>
            {recents.length > 0 ? (
              <span className="font-mono text-xs text-muted-foreground tabular-nums">{recents.length}</span>
            ) : null}
          </div>

          {recents.length >= 4 ? (
            <div className="border-b border-border/50 px-3 py-2">
              <div className="flex items-center gap-1.5 rounded-md border border-border/70 bg-background/75 px-2.5 py-1.5 focus-within:border-accent-warm/60">
                <Search className="size-3 shrink-0 text-muted-foreground" />
                <input
                  type="text"
                  value={recentFilter}
                  onChange={event => setRecentFilter(event.target.value)}
                  placeholder="Filter recent…"
                  aria-label="Filter recent folders"
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-foreground-subtle/50 focus:outline-none"
                />
              </div>
            </div>
          ) : null}

          <div className="max-h-52 min-h-0 flex-1 overflow-y-auto p-3 md:max-h-none">
            {recents.length === 0 ? (
              <div className="flex h-full min-h-28 items-center justify-center px-4 text-center text-xs leading-relaxed text-foreground-subtle/65">
                Recent Loreloom workspaces will appear here.
              </div>
            ) : filteredRecents.length > 0 ? (
              <div className="space-y-1.5">
                {filteredRecents.map(recent => {
                  const isCurrent = currentWorkspace?.path === recent.path
                  return (
                    <button
                      key={recent.path}
                      type="button"
                      disabled={busy}
                      onClick={() => void handleOpenFolder(recent.path)}
                      className={cn(
                        "flex w-full flex-col gap-1 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-surface-hover",
                        isCurrent && "bg-accent-warm-soft/35"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
                          <Folder className="size-3.5 shrink-0 text-accent-warm" />
                          <span className="truncate">{recent.name}</span>
                        </span>
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">
                          {isCurrent ? "Open" : formatRecentTime(recent.lastOpenedAt)}
                        </span>
                      </div>
                      <span title={recent.path} className="truncate pl-5.5 font-mono text-xs text-muted-foreground/85">
                        {abbreviateHomePath(recent.path, browseData?.homePath)}
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="py-8 text-center text-xs text-muted-foreground">No matching recent folders.</div>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}

/**
 * Two-column file and folder picker (current folder browser + actions on the left,
 * full-height recent workspaces on the right) with native OS actions in Electron Local mode.
 */
export function WorkspacePickerModal({
  open,
  onOpenChange,
  currentWorkspace,
  recents,
  onOpenWorkspace,
  onOpenTarget,
  desktopBackend,
}: WorkspacePickerModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl overflow-hidden p-0" aria-label="Open File or Folder">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <FolderOpen className="size-4 shrink-0 text-accent-warm" />
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold">Open File or Folder</DialogTitle>
              <DialogDescription className="text-xs text-foreground-subtle/75">
                Open any Markdown file or folder, or switch to a recent workspace.
              </DialogDescription>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {desktopBackend?.isElectron && desktopBackend.backendState ? (
              <BackendSwitcher
                backendState={desktopBackend.backendState}
                wslDistros={desktopBackend.wslDistros}
                wslError={desktopBackend.wslError}
                isLoadingDistros={desktopBackend.isLoadingDistros}
                isSwitching={desktopBackend.isSwitching}
                onSwitchBackend={target => desktopBackend.switchBackend(target)}
                onRefreshDistros={() => desktopBackend.refreshDistros()}
                variant="header"
              />
            ) : null}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close file and folder picker"
              onClick={() => onOpenChange(false)}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>

        {open ? (
          <WorkspacePickerBody
            currentWorkspace={currentWorkspace}
            recents={recents}
            onClose={() => onOpenChange(false)}
            onOpenWorkspace={onOpenWorkspace}
            onOpenTarget={onOpenTarget}
            desktopBackend={desktopBackend}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
