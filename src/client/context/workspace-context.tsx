import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import type { ReactNode } from "react"
import type { WorkspaceFileResponse } from "@shared/api-contracts"
import type { WorkspaceController } from "@/hooks/use-workspace"
import { useWorkspace } from "@/hooks/use-workspace"
import { useSseEvent } from "@/lib/api-context"
import type { ArticleDocumentSession, DocumentKey } from "@/lib/article-document-session"
import { countWords, estimateReadingMinutes } from "@/lib/studio-format"

const TOAST_DURATION_MS = 2600
const METRICS_DEBOUNCE_MS = 160

/** Callbacks registered by `ArticleSessionProvider` to refresh article sidecars after saves or external disk edits. */
export interface WorkspaceDocumentLifecycleCallbacks {
  onFileSaved?: (key: DocumentKey, file: WorkspaceFileResponse) => void
  onExternalFileChanged?: (changedPaths: string[]) => void
}

/** Lightweight external store for transient editorial toast notices so showing a toast never re-renders the IDE shell. */
export class StudioToastStore {
  private message: string | null = null
  private timer: number | null = null
  private readonly listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): string | null => this.message

  show = (nextMessage: string): void => {
    this.message = nextMessage
    this.emit()
    if (this.timer !== null) {
      window.clearTimeout(this.timer)
    }
    this.timer = window.setTimeout(() => {
      this.timer = null
      this.message = null
      this.emit()
    }, TOAST_DURATION_MS)
  }

  dispose = (): void => {
    if (this.timer !== null) {
      window.clearTimeout(this.timer)
      this.timer = null
    }
    this.listeners.clear()
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}

export interface WorkspaceContextValue extends WorkspaceController {
  /** Imperatively registers sidecar refresh hooks without causing provider re-renders. */
  registerDocumentLifecycleCallbacks: (callbacks: WorkspaceDocumentLifecycleCallbacks) => () => void
  /** Displays a transient editorial toast message via the isolated toast store. */
  showToast: (message: string) => void
  /** External toast store consumed only by the floating toast pill. */
  toastStore: StudioToastStore
}

/** Context holding workspace metadata, file tree, tabs, recents, and `ArticleDocumentSession` (excluding high-frequency `draftContent`). */
export const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export interface WorkspaceProviderProps {
  /** Optional injected value for isolated component tests. */
  value?: WorkspaceContextValue
  children: ReactNode
}

function LiveWorkspaceProvider({ children }: { children: ReactNode }) {
  const lifecycleCallbacksRef = useRef<WorkspaceDocumentLifecycleCallbacks>({})
  const toastStore = useMemo(() => new StudioToastStore(), [])

  useEffect(() => () => toastStore.dispose(), [toastStore])

  const handleFileSaved = useCallback((key: DocumentKey, file: WorkspaceFileResponse): void => {
    lifecycleCallbacksRef.current.onFileSaved?.(key, file)
  }, [])

  const handleExternalFileChanged = useCallback((changedPaths: string[]): void => {
    lifecycleCallbacksRef.current.onExternalFileChanged?.(changedPaths)
  }, [])

  const workspaceController = useWorkspace({
    onFileSaved: handleFileSaved,
    onExternalFileChanged: handleExternalFileChanged,
  })

  useSseEvent("workspace:changed", workspaceController.handleWorkspaceChanged)
  useSseEvent("workspace:initialized", workspaceController.handleWorkspaceInitialized)

  const registerDocumentLifecycleCallbacks = useCallback((callbacks: WorkspaceDocumentLifecycleCallbacks) => {
    lifecycleCallbacksRef.current = callbacks
    return () => {
      if (lifecycleCallbacksRef.current === callbacks) {
        lifecycleCallbacksRef.current = {}
      }
    }
  }, [])

  const contextValue = useMemo<WorkspaceContextValue>(
    () => ({
      workspace: workspaceController.workspace,
      tree: workspaceController.tree,
      recents: workspaceController.recents,
      openTabs: workspaceController.openTabs,
      recentFilePaths: workspaceController.recentFilePaths,
      workspaceVersion: workspaceController.workspaceVersion,
      activeFilePath: workspaceController.activeFilePath,
      activeFile: workspaceController.activeFile,
      documentSession: workspaceController.documentSession,
      lastSyncedAt: workspaceController.lastSyncedAt,
      isLoadingWorkspace: workspaceController.isLoadingWorkspace,
      isInitializingWorkspace: workspaceController.isInitializingWorkspace,
      isLoadingFile: workspaceController.isLoadingFile,
      error: workspaceController.error,
      openWorkspace: workspaceController.openWorkspace,
      initializeWorkspace: workspaceController.initializeWorkspace,
      refreshWorkspace: workspaceController.refreshWorkspace,
      selectFile: workspaceController.selectFile,
      closeTab: workspaceController.closeTab,
      closeOtherTabs: workspaceController.closeOtherTabs,
      closeAllTabs: workspaceController.closeAllTabs,
      saveFile: workspaceController.saveFile,
      acceptDiskFile: workspaceController.acceptDiskFile,
      createFile: workspaceController.createFile,
      createFolder: workspaceController.createFolder,
      renameEntry: workspaceController.renameEntry,
      moveEntry: workspaceController.moveEntry,
      deleteEntry: workspaceController.deleteEntry,
      handleWorkspaceChanged: workspaceController.handleWorkspaceChanged,
      handleWorkspaceInitialized: workspaceController.handleWorkspaceInitialized,
      clearError: workspaceController.clearError,
      registerDocumentLifecycleCallbacks,
      showToast: toastStore.show,
      toastStore,
    }),
    [
      registerDocumentLifecycleCallbacks,
      toastStore,
      workspaceController.acceptDiskFile,
      workspaceController.activeFile,
      workspaceController.activeFilePath,
      workspaceController.clearError,
      workspaceController.closeAllTabs,
      workspaceController.closeOtherTabs,
      workspaceController.closeTab,
      workspaceController.createFile,
      workspaceController.createFolder,
      workspaceController.deleteEntry,
      workspaceController.documentSession,
      workspaceController.error,
      workspaceController.handleWorkspaceChanged,
      workspaceController.handleWorkspaceInitialized,
      workspaceController.initializeWorkspace,
      workspaceController.isInitializingWorkspace,
      workspaceController.isLoadingFile,
      workspaceController.isLoadingWorkspace,
      workspaceController.lastSyncedAt,
      workspaceController.moveEntry,
      workspaceController.openTabs,
      workspaceController.openWorkspace,
      workspaceController.recentFilePaths,
      workspaceController.recents,
      workspaceController.refreshWorkspace,
      workspaceController.renameEntry,
      workspaceController.saveFile,
      workspaceController.selectFile,
      workspaceController.tree,
      workspaceController.workspace,
      workspaceController.workspaceVersion,
    ]
  )

  return <WorkspaceContext.Provider value={contextValue}>{children}</WorkspaceContext.Provider>
}

/** Provides workspace state, tab history, file CRUD actions, and `ArticleDocumentSession` to the studio shell. */
export function WorkspaceProvider({ value, children }: WorkspaceProviderProps) {
  if (value) {
    return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
  }
  return <LiveWorkspaceProvider>{children}</LiveWorkspaceProvider>
}

/** Returns the active `WorkspaceContextValue`. Must be called inside `WorkspaceProvider`. */
export function useWorkspaceContext(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext)
  if (!ctx) {
    throw new Error("useWorkspaceContext must be used inside a WorkspaceProvider")
  }
  return ctx
}

/** Returns the stable `ArticleDocumentSession` instance without subscribing to draft edits. */
export function useDocumentSession(): ArticleDocumentSession {
  return useWorkspaceContext().documentSession
}

/** Subscribes narrowly to the dirty file path (`string | null`), re-rendering only on clean/dirty flips. */
export function useDirtyFilePath(): string | null {
  const session = useDocumentSession()
  const getDirtyPath = useCallback(() => {
    const snap = session.getSnapshot()
    return snap.isDirty && snap.key ? snap.key.filePath : null
  }, [session])
  return useSyncExternalStore(session.subscribe, getDirtyPath, getDirtyPath)
}

/** Subscribes narrowly to the active document's dirty flag (`boolean`). */
export function useIsDraftDirty(): boolean {
  const session = useDocumentSession()
  const getIsDirty = useCallback(() => session.getSnapshot().isDirty, [session])
  return useSyncExternalStore(session.subscribe, getIsDirty, getIsDirty)
}

export interface DraftMetrics {
  wordCount: number
  charCount: number
  readingMinutes: number
  isDirty: boolean
}

function computeDraftMetrics(session: ArticleDocumentSession, fallbackContent: string): DraftMetrics {
  const snap = session.getSnapshot()
  const content = snap.key ? snap.draftContent : fallbackContent
  const wordCount = countWords(content)
  return {
    wordCount,
    charCount: content.length,
    readingMinutes: estimateReadingMinutes(wordCount),
    isDirty: snap.isDirty,
  }
}

/**
 * Narrow subscription hook for status-bar document counters (`wordCount`, `charCount`, `readingMinutes`, `isDirty`).
 * Debounces rapid typing updates so keystrokes in `DraftEditor` never re-render the surrounding IDE shell.
 */
export function useDraftMetrics(): DraftMetrics {
  const { activeFile, documentSession } = useWorkspaceContext()
  const fallbackContent = activeFile?.content ?? ""
  const [metrics, setMetrics] = useState<DraftMetrics>(() => computeDraftMetrics(documentSession, fallbackContent))

  useEffect(() => {
    let timer: number | null = null
    let lastKeyId = documentSession.getSnapshot().key
      ? `${documentSession.getSnapshot().key?.workspacePath}\0${documentSession.getSnapshot().key?.filePath}`
      : null

    const commit = (): void => {
      const next = computeDraftMetrics(documentSession, fallbackContent)
      setMetrics(prev =>
        prev.wordCount === next.wordCount &&
        prev.charCount === next.charCount &&
        prev.readingMinutes === next.readingMinutes &&
        prev.isDirty === next.isDirty
          ? prev
          : next
      )
    }

    commit()

    const unsubscribe = documentSession.subscribe(() => {
      const snap = documentSession.getSnapshot()
      const currentKeyId = snap.key ? `${snap.key.workspacePath}\0${snap.key.filePath}` : null
      const keyChanged = currentKeyId !== lastKeyId
      lastKeyId = currentKeyId

      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }

      if (keyChanged || !snap.isDirty) {
        commit()
        return
      }

      timer = window.setTimeout(() => {
        timer = null
        commit()
      }, METRICS_DEBOUNCE_MS)
    })

    return () => {
      unsubscribe()
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [documentSession, fallbackContent])

  return metrics
}

/** Subscribes exclusively to transient editorial toast messages. */
export function useStudioToast(): string | null {
  const { toastStore } = useWorkspaceContext()
  return useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot, toastStore.getSnapshot)
}
