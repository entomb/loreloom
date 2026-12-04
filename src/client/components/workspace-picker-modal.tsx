import { useCallback, useEffect, useRef, useState } from "react"
import type { FormEvent, MutableRefObject } from "react"
import { ArrowUp, Check, Clock, Folder, FolderOpen, FolderSearch, Home, Loader2, Sparkles, X } from "lucide-react"
import type { DirectoryBrowseResponse } from "@shared/api-contracts"
import type { RecentWorkspace, WorkspaceInfo } from "@shared/domain-types"
import { BackendSwitcher } from "@/components/backend-switcher"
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

export interface WorkspacePickerModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentWorkspace: WorkspaceInfo | null
  recents: RecentWorkspace[]
  onOpenWorkspace: (dirPath: string) => Promise<void>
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
  desktopBackend?: DesktopBackendController
}

function WorkspacePickerBody({
  currentWorkspace,
  recents,
  onClose,
  onOpenWorkspace,
  desktopBackend,
}: WorkspacePickerBodyProps) {
  const api = useLoreloomApi()
  const [pathInput, setPathInput] = useState(currentWorkspace?.path ?? "")
  const [browseData, setBrowseData] = useState<DirectoryBrowseResponse | null>(null)
  const [isBrowsing, setIsBrowsing] = useState(true)
  const [isOpening, setIsOpening] = useState(false)
  const [isPickingOsFolder, setIsPickingOsFolder] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const showOsFolderPicker = Boolean(desktopBackend?.isElectron && desktopBackend.backendState?.target.kind === "local")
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

  const handleOpenPath = useCallback(
    async (targetPath: string): Promise<void> => {
      const trimmed = targetPath.trim()
      if (!trimmed) {
        setError("Enter or select a folder path.")
        return
      }
      setIsOpening(true)
      setError(null)
      try {
        await onOpenWorkspace(trimmed)
        onClose()
      } catch (openError) {
        setError(openError instanceof Error ? openError.message : "Unable to open folder")
      } finally {
        setIsOpening(false)
      }
    },
    [onClose, onOpenWorkspace]
  )

  const handleSubmitPath = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    void handleOpenPath(pathInput)
  }

  const handlePickOsFolder = useCallback(async (): Promise<void> => {
    if (!desktopBackend) {
      return
    }
    setIsPickingOsFolder(true)
    setError(null)
    try {
      const selectedPath = await desktopBackend.pickFolder()
      if (selectedPath) {
        setPathInput(selectedPath)
        await handleOpenPath(selectedPath)
      }
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : "Unable to open OS folder picker")
    } finally {
      setIsPickingOsFolder(false)
    }
  }, [desktopBackend, handleOpenPath])

  return (
    <div className="flex flex-col gap-4 p-4">
      {/* Direct Path Input */}
      <form onSubmit={handleSubmitPath} className="flex items-center gap-2">
        <input
          type="text"
          value={pathInput}
          onChange={event => setPathInput(event.target.value)}
          placeholder="/path/to/folder"
          aria-label="Workspace directory path"
          className="h-8 flex-1 rounded-md border border-border-strong bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-foreground-subtle/50 focus:border-accent-warm focus:outline-none"
        />
        {showOsFolderPicker ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isOpening || isPickingOsFolder || desktopBackend?.isSwitching}
            onClick={() => void handlePickOsFolder()}
          >
            {isPickingOsFolder ? <Loader2 className="size-3.5 animate-spin" /> : <FolderSearch className="size-3.5" />}
            <span>Browse OS Folder…</span>
          </Button>
        ) : null}
        <Button
          type="submit"
          variant="default"
          size="sm"
          disabled={isOpening || isPickingOsFolder || !pathInput.trim()}
        >
          {isOpening ? <Loader2 className="size-3.5 animate-spin" /> : null}
          <span>Open</span>
        </Button>
      </form>

      {displayedError ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {displayedError}
        </div>
      ) : null}

      {/* Server Directory Browser */}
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
            <span title={browseData?.currentPath} className="ml-1 truncate font-mono text-[11px] text-muted-foreground">
              {browseData?.currentPath ?? "Loading..."}
            </span>
          </div>

          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!browseData?.currentPath || isOpening}
            onClick={() => {
              if (browseData?.currentPath) {
                void handleOpenPath(browseData.currentPath)
              }
            }}
          >
            Use Current Folder
          </Button>
        </div>

        <div className="max-h-56 overflow-y-auto p-1">
          {isBrowsing ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-foreground-subtle/65">
              <Loader2 className="size-3.5 animate-spin" />
              <span>Loading folders...</span>
            </div>
          ) : browseData && browseData.directories.length > 0 ? (
            <ul className="space-y-0.5">
              {browseData.directories.map(dir => {
                const isCurrent = currentWorkspace?.path === dir.path
                return (
                  <li
                    key={dir.path}
                    className="group flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-xs transition-colors hover:bg-surface-hover"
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
                        <Badge variant="warm" className="shrink-0 px-1.5 py-0 font-mono text-[9px]">
                          <Sparkles className="mr-0.5 size-2.5" />
                          Loreloom
                        </Badge>
                      ) : null}
                      {isCurrent ? (
                        <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-status-ok">
                          <Check className="size-3" />
                          Open
                        </span>
                      ) : null}
                    </button>

                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={isOpening}
                      onClick={() => void handleOpenPath(dir.path)}
                      className="h-5 px-2 text-[11px] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      Open
                    </Button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <div className="py-8 text-center text-xs text-foreground-subtle/65">No subfolders here.</div>
          )}
        </div>
      </div>

      {/* Recent Workspaces */}
      {recents.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.07em] text-muted-foreground uppercase">
            <Clock className="size-3" />
            <span>Recent Workspaces</span>
          </div>

          <div className="max-h-36 space-y-1 overflow-y-auto">
            {recents.map(recent => {
              const isCurrent = currentWorkspace?.path === recent.path
              return (
                <button
                  key={recent.path}
                  type="button"
                  disabled={isOpening}
                  onClick={() => void handleOpenPath(recent.path)}
                  className={cn(
                    "flex w-full items-center justify-between gap-3 rounded-md border border-border bg-background/60 px-2.5 py-1.5 text-left transition-colors hover:border-border-strong hover:bg-surface-hover",
                    isCurrent && "border-accent-warm/50 bg-accent-warm-soft/30"
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <span className="truncate">{recent.name}</span>
                      {isCurrent ? (
                        <Badge variant="warm" className="font-mono text-[9px]">
                          Current
                        </Badge>
                      ) : null}
                    </div>
                    <div className="truncate font-mono text-[10px] text-muted-foreground">{recent.path}</div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {formatRecentTime(recent.lastOpenedAt)}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Localhost workspace folder picker combining direct path entry, server-side directory
 * browsing, and persisted recent workspaces.
 */
export function WorkspacePickerModal({
  open,
  onOpenChange,
  currentWorkspace,
  recents,
  onOpenWorkspace,
  desktopBackend,
}: WorkspacePickerModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl p-0" aria-label="Open Workspace Folder">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <FolderOpen className="size-4 shrink-0 text-accent-warm" />
            <div className="min-w-0">
              <DialogTitle className="text-sm font-semibold">Open Workspace Folder</DialogTitle>
              <DialogDescription className="text-[11px] text-foreground-subtle/75">
                Choose a local folder of Markdown files.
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
              aria-label="Close workspace picker"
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
            desktopBackend={desktopBackend}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
