import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { FormEvent, MutableRefObject } from "react"
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Folder,
  FolderOpen,
  Home,
  Loader2,
  Search,
  Sparkles,
  X,
} from "lucide-react"
import type { DirectoryBrowseResponse } from "@shared/api-contracts"
import type { RecentWorkspace, WorkspaceInfo } from "@shared/domain-types"
import { BackendSwitcher } from "@/components/shell/backend-switcher"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { DesktopBackendController } from "@/hooks/use-desktop-backend"
import type { LoreloomTransport } from "@/lib/api"
import { useLoreloomApi } from "@/lib/api-context"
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
  const [showPathBrowserInDesktop, setShowPathBrowserInDesktop] = useState(false)
  const showPathBrowser = !hasNativeDialogs || showPathBrowserInDesktop
  const [recentFilter, setRecentFilter] = useState("")
  const [pathInput, setPathInput] = useState(currentWorkspace?.path ?? "")
  const [browseData, setBrowseData] = useState<DirectoryBrowseResponse | null>(null)
  const [isBrowsing, setIsBrowsing] = useState(false)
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
    if (!showPathBrowser) {
      return
    }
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
  }, [api, currentWorkspace?.path, handleBrowseLoaded, handleBrowseSettled, showPathBrowser])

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
    void handleOpenPathInput(pathInput)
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
    <div className="flex flex-col gap-3.5 p-4">
      {/* Native OS Actions (Electron Local mode) */}
      {hasNativeDialogs ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="default"
            size="sm"
            className="flex-1"
            disabled={busy}
            onClick={() => void handlePickOsFile()}
          >
            {isPickingOsDialog === "file" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <FileText className="size-3.5" />
            )}
            <span>Open File…</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="flex-1"
            disabled={busy}
            onClick={() => void handlePickOsFolder()}
          >
            {isPickingOsDialog === "folder" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <FolderOpen className="size-3.5" />
            )}
            <span>Open Folder…</span>
          </Button>
        </div>
      ) : null}

      {displayedError ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {displayedError}
        </div>
      ) : null}

      {/* Recent Workspaces */}
      {recents.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold tracking-[0.07em] text-muted-foreground uppercase">
              <Clock className="size-3" />
              <span>Recent</span>
            </div>
            {recents.length >= 4 ? (
              <div className="flex items-center gap-1 rounded-md border border-border/70 bg-background/75 px-2 py-0.5 focus-within:border-accent-warm/60">
                <Search className="size-3 text-muted-foreground" />
                <input
                  type="text"
                  value={recentFilter}
                  onChange={event => setRecentFilter(event.target.value)}
                  placeholder="Filter recent…"
                  aria-label="Filter recent folders"
                  className="w-36 bg-transparent text-xs text-foreground placeholder:text-foreground-subtle/50 focus:outline-none"
                />
              </div>
            ) : null}
          </div>

          <div className="max-h-48 space-y-1 overflow-y-auto">
            {filteredRecents.length > 0 ? (
              filteredRecents.map(recent => {
                const isCurrent = currentWorkspace?.path === recent.path
                return (
                  <button
                    key={recent.path}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleOpenFolder(recent.path)}
                    className={cn(
                      "flex w-full items-center justify-between gap-3 rounded-md border border-border/70 bg-background/60 px-2.5 py-1.5 text-left transition-colors hover:border-border-strong hover:bg-surface-hover",
                      isCurrent && "border-accent-warm/50 bg-accent-warm-soft/30"
                    )}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                        <Folder className="size-3.5 shrink-0 text-accent-warm" />
                        <span className="truncate">{recent.name}</span>
                        {isCurrent ? (
                          <Badge variant="warm" className="font-mono text-xs">
                            Current
                          </Badge>
                        ) : null}
                      </div>
                      <div className="truncate pl-5 font-mono text-xs text-muted-foreground">{recent.path}</div>
                    </div>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {formatRecentTime(recent.lastOpenedAt)}
                    </span>
                  </button>
                )
              })
            ) : (
              <div className="py-4 text-center text-xs text-muted-foreground">No matching recent folders.</div>
            )}
          </div>
        </div>
      ) : null}

      {/* Secondary Toggle for Direct Path / Server Browser in Native Desktop Mode */}
      {hasNativeDialogs ? (
        <button
          type="button"
          onClick={() => setShowPathBrowserInDesktop(open => !open)}
          className="flex w-fit items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          {showPathBrowserInDesktop ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          <span>{showPathBrowserInDesktop ? "Hide path browser" : "Open by path…"}</span>
        </button>
      ) : null}

      {/* Direct Path Input & Server Directory/File Browser */}
      {showPathBrowser ? (
        <div className="space-y-3">
          <form onSubmit={handleSubmitPath} className="flex items-center gap-2">
            <input
              type="text"
              value={pathInput}
              onChange={event => setPathInput(event.target.value)}
              placeholder="/path/to/folder or /path/to/file.md"
              aria-label="Folder or Markdown file path"
              className="h-8 flex-1 rounded-md border border-border-strong bg-background px-2.5 font-mono text-sm text-foreground placeholder:text-foreground-subtle/50 focus:border-accent-warm focus:outline-none"
            />
            <Button type="submit" variant="default" size="sm" disabled={busy || !pathInput.trim()}>
              {isOpening ? <Loader2 className="size-3.5 animate-spin" /> : null}
              <span>Open</span>
            </Button>
          </form>

          <div className="overflow-hidden rounded-md border border-border bg-background/70">
            <div className="flex items-center justify-between gap-2 border-b border-border bg-panel/70 px-2.5 py-1.5">
              <div className="flex min-w-0 items-center gap-1">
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
                <span title={browseData?.currentPath} className="ml-1 truncate font-mono text-xs text-muted-foreground">
                  {browseData?.currentPath ?? "Loading..."}
                </span>
              </div>

              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!browseData?.currentPath || busy}
                onClick={() => {
                  if (browseData?.currentPath) {
                    void handleOpenFolder(browseData.currentPath)
                  }
                }}
              >
                Open Folder
              </Button>
            </div>

            <div className="max-h-56 overflow-y-auto p-1">
              {isBrowsing ? (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-foreground-subtle/65">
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
                        className="group flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-sm transition-colors hover:bg-surface-hover"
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
                      className="group flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-sm transition-colors hover:bg-surface-hover"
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
                        File
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="py-8 text-center text-sm text-foreground-subtle/65">
                  No subfolders or Markdown files here.
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * File and folder launcher prioritizing native OS dialogs and recent projects in Electron
 * while keeping direct path entry and server directory/file browsing available on localhost or WSL.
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
      <DialogContent className="max-w-xl p-0" aria-label="Open File or Folder">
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
