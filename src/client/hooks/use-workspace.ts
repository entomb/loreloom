import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  SseWorkspaceChangedPayload,
  SseWorkspaceInitializedPayload,
  WorkspaceChangeItem,
  WorkspaceFileResponse,
  WorkspaceStateResponse,
  WorkspaceUiState,
  WorkspaceUiStatePatch,
} from "@shared/api-contracts"
import { isImageFilePath } from "@shared/domain-types"
import type { RecentWorkspace, WorkspaceInfo, WorkspaceTreeNode } from "@shared/domain-types"
import type { WriteFileApiOptions } from "@/lib/api"
import { useLoreloomApi, useSseReconnect } from "@/lib/api-context"
import { ArticleDocumentSession } from "@/lib/article-document-session"
import type { DocumentKey } from "@/lib/article-document-session"
import { getBasename } from "@/lib/studio-format"
import { fetchUiStateSafe, patchUiStateSafe } from "@/lib/ui-state-persistence"

const LEGACY_LAST_WORKSPACE_STORAGE_KEY = "loreloom:last-workspace"
const LEGACY_LAST_FILE_KEY_PREFIX = "loreloom:last-file:"
const LEGACY_OPEN_TABS_KEY_PREFIX = "loreloom:open-tabs:"
const LEGACY_RECENT_FILES_KEY_PREFIX = "loreloom:recent-files:"
const MAX_RECENT_FILES = 25

function findNodeInTree(nodes: WorkspaceTreeNode[], targetPath: string): WorkspaceTreeNode | null {
  for (const node of nodes) {
    if (node.path === targetPath) {
      return node
    }
    if (node.children) {
      const found = findNodeInTree(node.children, targetPath)
      if (found) {
        return found
      }
    }
  }
  return null
}

function getParentPosixPath(entryPath: string): string | null {
  const slashIndex = entryPath.lastIndexOf("/")
  return slashIndex === -1 ? null : entryPath.slice(0, slashIndex)
}

function remapPath(entryPath: string, fromPath: string, toPath: string): string {
  if (entryPath === fromPath) {
    return toPath
  }
  if (entryPath.startsWith(`${fromPath}/`)) {
    return `${toPath}/${entryPath.slice(fromPath.length + 1)}`
  }
  return entryPath
}

function isEntryOrDescendant(candidate: string, target: string): boolean {
  return candidate === target || candidate.startsWith(`${target}/`)
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of paths) {
    if (item && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result
}

function readLegacyStoredString(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function clearLegacyStoredString(key: string): void {
  try {
    window.localStorage.removeItem(key)
  } catch {
    // Ignore storage quota / privacy-mode failures.
  }
}

function readLegacyStoredStringArray(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) {
      return []
    }
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      return []
    }
    return dedupePaths(parsed.filter((item): item is string => typeof item === "string" && item.length > 0))
  } catch {
    return []
  }
}

export interface UseWorkspaceOptions {
  /** Invoked once after `documentSession.flush()` saves the active file to disk. */
  onFileSaved?: (key: DocumentKey, file: WorkspaceFileResponse) => void
  /** Invoked when a non-self-write external filesystem change affects one or more paths. */
  onExternalFileChanged?: (changedPaths: string[]) => void
  /** Optional override for self-write SSE echo suppression window (in milliseconds). */
  selfWriteSuppressionMs?: number
}

export interface OpenWorkspaceOptions {
  /** Workspace-relative POSIX file path to open immediately instead of the last-active tab. */
  initialFilePath?: string
}

export interface WorkspaceController {
  workspace: WorkspaceInfo | null
  tree: WorkspaceTreeNode[]
  recents: RecentWorkspace[]
  openTabs: string[]
  recentFilePaths: string[]
  workspaceVersion: number
  activeFilePath: string | null
  activeFile: WorkspaceFileResponse | null
  documentSession: ArticleDocumentSession
  lastSyncedAt: string | null
  isLoadingWorkspace: boolean
  isInitializingWorkspace: boolean
  isLoadingFile: boolean
  error: string | null
  openWorkspace: (dirPath: string, options?: OpenWorkspaceOptions) => Promise<void>
  initializeWorkspace: () => Promise<void>
  refreshWorkspace: () => Promise<void>
  selectFile: (filePath: string) => Promise<void>
  closeTab: (filePath: string) => Promise<void>
  closeOtherTabs: (keepPath: string) => Promise<void>
  closeAllTabs: () => void
  saveFile: (filePath: string, content: string, options?: WriteFileApiOptions) => Promise<WorkspaceFileResponse>
  acceptDiskFile: (file: WorkspaceFileResponse) => void
  createFile: (filePath: string, content?: string) => Promise<void>
  createFolder: (folderPath: string) => Promise<void>
  renameEntry: (oldPath: string, newName: string) => Promise<void>
  moveEntry: (fromPath: string, targetFolderPath: string | null) => Promise<void>
  deleteEntry: (entryPath: string) => Promise<void>
  handleWorkspaceChanged: (payload: SseWorkspaceChangedPayload) => void
  handleWorkspaceInitialized: (payload: SseWorkspaceInitializedPayload) => void
  clearError: () => void
}

/**
 * Coordinates open workspace state, auto-reopen on page reload, multi-file editor tabs,
 * file CRUD operations, the single `ArticleDocumentSession` owner, and live SSE workspace refresh.
 */
export function useWorkspace(options: UseWorkspaceOptions = {}): WorkspaceController {
  const api = useLoreloomApi()
  const { onFileSaved, onExternalFileChanged, selfWriteSuppressionMs } = options

  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null)
  const [tree, setTree] = useState<WorkspaceTreeNode[]>([])
  const [recents, setRecents] = useState<RecentWorkspace[]>([])
  const [openTabs, setOpenTabs] = useState<string[]>([])
  const [recentFilePaths, setRecentFilePaths] = useState<string[]>([])
  const [workspaceVersion, setWorkspaceVersion] = useState(0)
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null)
  const [activeFile, setActiveFile] = useState<WorkspaceFileResponse | null>(null)
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null)
  const [isLoadingWorkspace, setIsLoadingWorkspace] = useState(true)
  const [isInitializingWorkspace, setIsInitializingWorkspace] = useState(false)
  const [isLoadingFile, setIsLoadingFile] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const workspacePathRef = useRef<string | null>(null)
  const treeRef = useRef<WorkspaceTreeNode[]>([])
  const openTabsRef = useRef<string[]>([])
  const recentFilePathsRef = useRef<string[]>([])
  const uiWorkspacesRef = useRef<Record<string, WorkspaceUiState>>({})
  const activeFilePathRef = useRef<string | null>(null)
  const activeFileHashRef = useRef<string | null>(null)
  const workspaceRequestSeqRef = useRef(0)
  const workspaceAbortRef = useRef<AbortController | null>(null)
  const openingWorkspaceCountRef = useRef(0)
  const fileRequestSeqRef = useRef(0)
  const fileAbortRef = useRef<AbortController | null>(null)
  const isMountedRef = useRef(true)
  const onFileSavedRef = useRef(onFileSaved)
  const onExternalFileChangedRef = useRef(onExternalFileChanged)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      workspaceRequestSeqRef.current += 1
      fileRequestSeqRef.current += 1
      workspaceAbortRef.current?.abort()
      fileAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    workspacePathRef.current = workspace?.path ?? null
    treeRef.current = tree
    openTabsRef.current = openTabs
    recentFilePathsRef.current = recentFilePaths
    activeFilePathRef.current = activeFilePath
    activeFileHashRef.current = activeFile?.hash ?? null
  }, [activeFile?.hash, activeFilePath, openTabs, recentFilePaths, tree, workspace?.path])

  useEffect(() => {
    onFileSavedRef.current = onFileSaved
    onExternalFileChangedRef.current = onExternalFileChanged
  }, [onExternalFileChanged, onFileSaved])

  const documentSession = useMemo(
    () =>
      new ArticleDocumentSession({
        writeFile: (filePath, content, writeOptions) => api.writeFile(filePath, content, writeOptions),
        ...(selfWriteSuppressionMs !== undefined ? { selfWriteSuppressionMs } : {}),
      }),
    [api, selfWriteSuppressionMs]
  )

  useEffect(() => {
    documentSession.setCallbacks({
      onSaved: (key, saved) => {
        if (workspacePathRef.current === key.workspacePath && activeFilePathRef.current === key.filePath) {
          activeFileHashRef.current = saved.hash
          setActiveFile(saved)
        }
        onFileSavedRef.current?.(key, saved)
      },
      onDiskAccepted: (key, latest) => {
        if (workspacePathRef.current === key.workspacePath && activeFilePathRef.current === key.filePath) {
          activeFileHashRef.current = latest.hash
          setActiveFile(latest)
          setLastSyncedAt(new Date().toISOString())
        }
        onExternalFileChangedRef.current?.([latest.path])
      },
    })
  }, [documentSession])

  const beginWorkspaceRequest = useCallback((): { seq: number; controller: AbortController } => {
    workspaceAbortRef.current?.abort()
    const controller = new AbortController()
    workspaceAbortRef.current = controller
    const seq = ++workspaceRequestSeqRef.current
    return { seq, controller }
  }, [])

  const clearActiveDocument = useCallback((): void => {
    fileAbortRef.current?.abort()
    fileRequestSeqRef.current += 1
    setIsLoadingFile(false)
    documentSession.close()
    activeFilePathRef.current = null
    activeFileHashRef.current = null
    setActiveFilePath(null)
    setActiveFile(null)
  }, [documentSession])

  const persistWorkspaceUiPatch = useCallback(
    (wsPath: string, patch: WorkspaceUiStatePatch): void => {
      const existing = uiWorkspacesRef.current[wsPath] ?? {
        openTabs: [],
        recentFilePaths: [],
        lastActiveFilePath: null,
      }
      uiWorkspacesRef.current[wsPath] = {
        openTabs: patch.openTabs !== undefined ? patch.openTabs : existing.openTabs,
        recentFilePaths: patch.recentFilePaths !== undefined ? patch.recentFilePaths : existing.recentFilePaths,
        lastActiveFilePath:
          patch.lastActiveFilePath !== undefined ? patch.lastActiveFilePath : existing.lastActiveFilePath,
      }
      void patchUiStateSafe(api, {
        workspaces: {
          [wsPath]: patch,
        },
      })
    },
    [api]
  )

  const persistLastWorkspacePath = useCallback(
    (wsPath: string | null): void => {
      void patchUiStateSafe(api, { lastWorkspacePath: wsPath })
    },
    [api]
  )

  const commitOpenTabs = useCallback(
    (nextTabs: string[], workspacePathOverride?: string | null, persist = true): void => {
      const deduped = dedupePaths(nextTabs)
      openTabsRef.current = deduped
      setOpenTabs(deduped)
      const wsPath = workspacePathOverride !== undefined ? workspacePathOverride : workspacePathRef.current
      if (persist && wsPath) {
        persistWorkspaceUiPatch(wsPath, { openTabs: deduped })
      }
    },
    [persistWorkspaceUiPatch]
  )

  const commitRecentFiles = useCallback(
    (nextRecents: string[], workspacePathOverride?: string | null, persist = true): void => {
      const deduped = dedupePaths(nextRecents).slice(0, MAX_RECENT_FILES)
      recentFilePathsRef.current = deduped
      setRecentFilePaths(deduped)
      const wsPath = workspacePathOverride !== undefined ? workspacePathOverride : workspacePathRef.current
      if (persist && wsPath) {
        persistWorkspaceUiPatch(wsPath, { recentFilePaths: deduped })
      }
    },
    [persistWorkspaceUiPatch]
  )

  const recordFileActivated = useCallback(
    (filePath: string, workspacePathOverride?: string | null): void => {
      const currentTabs = openTabsRef.current
      const nextTabs = currentTabs.includes(filePath) ? currentTabs : dedupePaths([...currentTabs, filePath])
      openTabsRef.current = nextTabs
      setOpenTabs(nextTabs)

      const nextRecents = dedupePaths([
        filePath,
        ...recentFilePathsRef.current.filter(item => item !== filePath),
      ]).slice(0, MAX_RECENT_FILES)
      recentFilePathsRef.current = nextRecents
      setRecentFilePaths(nextRecents)

      const wsPath = workspacePathOverride !== undefined ? workspacePathOverride : workspacePathRef.current
      if (wsPath) {
        persistWorkspaceUiPatch(wsPath, {
          openTabs: nextTabs,
          recentFilePaths: nextRecents,
          lastActiveFilePath: filePath,
        })
      }
    },
    [persistWorkspaceUiPatch]
  )

  const loadFile = useCallback(
    async (
      filePath: string,
      loadOptions: { silent?: boolean; workspacePath?: string | null; externalReload?: boolean } = {}
    ): Promise<void> => {
      const targetWorkspacePath =
        loadOptions.workspacePath !== undefined ? loadOptions.workspacePath : workspacePathRef.current
      fileAbortRef.current?.abort()
      const requestSeq = ++fileRequestSeqRef.current

      if (isImageFilePath(filePath)) {
        documentSession.close()
        activeFilePathRef.current = filePath
        activeFileHashRef.current = null
        setActiveFilePath(filePath)
        setActiveFile(null)
        setIsLoadingFile(false)
        if (!loadOptions.externalReload) {
          recordFileActivated(filePath, targetWorkspacePath)
        }
        setError(null)
        return
      }

      const controller = new AbortController()
      fileAbortRef.current = controller
      if (!loadOptions.silent) {
        setIsLoadingFile(true)
      }

      try {
        const loaded = await api.readFile(filePath, controller.signal)
        if (!isMountedRef.current || controller.signal.aborted || requestSeq !== fileRequestSeqRef.current) {
          return
        }
        if (targetWorkspacePath !== workspacePathRef.current) {
          return
        }

        const currentSessionKey = documentSession.getSnapshot().key
        const isSameActiveDocument =
          loadOptions.externalReload &&
          targetWorkspacePath !== null &&
          currentSessionKey?.workspacePath === targetWorkspacePath &&
          currentSessionKey.filePath === loaded.path

        if (isSameActiveDocument && targetWorkspacePath) {
          const changed = documentSession.applyExternalReload(loaded, targetWorkspacePath)
          const nextSnap = documentSession.getSnapshot()
          // Never mutate activeFile.hash while an external conflict is pending (H2).
          if (changed && nextSnap.conflictFile === null && nextSnap.file) {
            activeFileHashRef.current = nextSnap.baseHash
            setActiveFile(nextSnap.file)
            setLastSyncedAt(new Date().toISOString())
            onExternalFileChangedRef.current?.([loaded.path])
          }
          setError(null)
          return
        }

        if (targetWorkspacePath) {
          documentSession.open({ workspacePath: targetWorkspacePath, filePath: loaded.path }, loaded)
        }
        activeFilePathRef.current = loaded.path
        activeFileHashRef.current = loaded.hash
        setActiveFilePath(loaded.path)
        setActiveFile(loaded)
        recordFileActivated(loaded.path, targetWorkspacePath)
        setError(null)
      } catch (loadError) {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          requestSeq !== fileRequestSeqRef.current ||
          targetWorkspacePath !== workspacePathRef.current
        ) {
          return
        }
        setError(loadError instanceof Error ? loadError.message : "Failed to load file")
      } finally {
        if (isMountedRef.current && requestSeq === fileRequestSeqRef.current && !loadOptions.silent) {
          setIsLoadingFile(false)
        }
      }
    },
    [api, documentSession, recordFileActivated]
  )

  const applyWorkspaceState = useCallback(
    (state: WorkspaceStateResponse, applyOptions: { persistLastWorkspace?: boolean } = {}) => {
      workspacePathRef.current = state.workspace?.path ?? null
      treeRef.current = state.tree
      setWorkspace(state.workspace)
      setTree(state.tree)
      setRecents(state.recents)
      setWorkspaceVersion(version => version + 1)
      // Only persist initialized Loreloom workspaces as the auto-reopen default so ad-hoc plain files don't hijack startup.
      if (state.workspace?.initialized && applyOptions.persistLastWorkspace !== false) {
        persistLastWorkspacePath(state.workspace.path)
      }
    },
    [persistLastWorkspacePath]
  )

  const restoreLastFileForWorkspace = useCallback(
    async (state: WorkspaceStateResponse, expectedWorkspaceSeq?: number, preferredFilePath?: string): Promise<void> => {
      if (expectedWorkspaceSeq !== undefined && expectedWorkspaceSeq !== workspaceRequestSeqRef.current) {
        return
      }
      if (!state.workspace) {
        commitOpenTabs([], null, false)
        commitRecentFiles([], null, false)
        clearActiveDocument()
        return
      }

      const wsPath = state.workspace.path
      const serverEntry = uiWorkspacesRef.current[wsPath]
      // Prefer server-persisted `/api/ui-state`; fall back to legacy localStorage only when no server record exists yet.
      const rawTabs = serverEntry
        ? serverEntry.openTabs
        : readLegacyStoredStringArray(`${LEGACY_OPEN_TABS_KEY_PREFIX}${wsPath}`)
      const rawRecents = serverEntry
        ? serverEntry.recentFilePaths
        : readLegacyStoredStringArray(`${LEGACY_RECENT_FILES_KEY_PREFIX}${wsPath}`)
      const savedFilePath = serverEntry
        ? serverEntry.lastActiveFilePath
        : readLegacyStoredString(`${LEGACY_LAST_FILE_KEY_PREFIX}${wsPath}`)

      const storedTabs = rawTabs.filter(tabPath => findNodeInTree(state.tree, tabPath)?.kind === "file")
      const storedRecents = rawRecents.filter(recentPath => findNodeInTree(state.tree, recentPath)?.kind === "file")
      const validPreferredFile =
        preferredFilePath && findNodeInTree(state.tree, preferredFilePath)?.kind === "file" ? preferredFilePath : null
      const validSavedFile =
        validPreferredFile ??
        (savedFilePath && findNodeInTree(state.tree, savedFilePath)?.kind === "file" ? savedFilePath : null)

      const initialTabs =
        validSavedFile && !storedTabs.includes(validSavedFile) ? [...storedTabs, validSavedFile] : storedTabs

      const shouldPersistPruned =
        serverEntry !== undefined &&
        (initialTabs.length !== serverEntry.openTabs.length ||
          storedRecents.length !== serverEntry.recentFilePaths.length ||
          validSavedFile !== serverEntry.lastActiveFilePath)

      commitOpenTabs(initialTabs, wsPath, false)
      commitRecentFiles(storedRecents, wsPath, false)

      if (shouldPersistPruned) {
        persistWorkspaceUiPatch(wsPath, {
          openTabs: initialTabs,
          recentFilePaths: storedRecents,
          lastActiveFilePath: validSavedFile ?? initialTabs[0] ?? null,
        })
      }

      const targetToOpen = validSavedFile ?? initialTabs[0] ?? null
      if (targetToOpen) {
        await loadFile(targetToOpen, { workspacePath: wsPath })
        return
      }

      clearActiveDocument()
    },
    [clearActiveDocument, commitOpenTabs, commitRecentFiles, loadFile, persistWorkspaceUiPatch]
  )

  useEffect(() => {
    const { seq, controller } = beginWorkspaceRequest()

    const bootstrapWorkspace = async (): Promise<void> => {
      setIsLoadingWorkspace(true)
      try {
        const [initialState, uiState] = await Promise.all([
          api.getWorkspace(controller.signal),
          fetchUiStateSafe(api, controller.signal),
        ])
        if (!isMountedRef.current || controller.signal.aborted || seq !== workspaceRequestSeqRef.current) {
          return
        }
        if (uiState) {
          uiWorkspacesRef.current = { ...uiState.workspaces }
        }

        if (initialState.workspace) {
          applyWorkspaceState(initialState, {
            persistLastWorkspace: uiState?.lastWorkspacePath !== initialState.workspace.path,
          })
          await restoreLastFileForWorkspace(initialState, seq)
          return
        }

        // Auto-reopen the last workspace saved in `/api/ui-state` (with legacy localStorage and server recents fallback).
        const savedPath =
          uiState?.lastWorkspacePath ??
          readLegacyStoredString(LEGACY_LAST_WORKSPACE_STORAGE_KEY) ??
          initialState.recents[0]?.path ??
          null
        if (savedPath) {
          try {
            const reopened = await api.openWorkspace(savedPath)
            if (!isMountedRef.current || controller.signal.aborted || seq !== workspaceRequestSeqRef.current) {
              return
            }
            applyWorkspaceState(reopened, {
              persistLastWorkspace: uiState?.lastWorkspacePath !== reopened.workspace?.path,
            })
            await restoreLastFileForWorkspace(reopened, seq)
            return
          } catch {
            // Saved folder may have been moved or deleted; fall back gracefully to picker state.
            persistLastWorkspacePath(null)
            clearLegacyStoredString(LEGACY_LAST_WORKSPACE_STORAGE_KEY)
          }
        }

        if (!isMountedRef.current || controller.signal.aborted || seq !== workspaceRequestSeqRef.current) {
          return
        }
        applyWorkspaceState(initialState, { persistLastWorkspace: false })
      } catch (bootError) {
        if (isMountedRef.current && !controller.signal.aborted && seq === workspaceRequestSeqRef.current) {
          setError(bootError instanceof Error ? bootError.message : "Failed to initialize workspace")
        }
      } finally {
        if (isMountedRef.current && !controller.signal.aborted && seq === workspaceRequestSeqRef.current) {
          setIsLoadingWorkspace(false)
        }
      }
    }

    void bootstrapWorkspace()
    return () => {
      controller.abort()
    }
  }, [api, applyWorkspaceState, beginWorkspaceRequest, persistLastWorkspacePath, restoreLastFileForWorkspace])

  const openWorkspace = useCallback(
    async (dirPath: string, openOptions?: OpenWorkspaceOptions): Promise<void> => {
      setError(null)
      // Flush active document against Workspace A BEFORE switching server workspace root (H3).
      if (documentSession.getSnapshot().key !== null) {
        const flushResult = await documentSession.flush({ saveSource: "autosave" })
        if (flushResult.status === "conflict") {
          const message = "Resolve external file conflict before switching workspaces."
          setError(message)
          throw new Error(message)
        }
        if (flushResult.status === "error") {
          const message = `Could not save active file before switching workspaces: ${flushResult.error.message}`
          setError(message)
          throw new Error(message, { cause: flushResult.error })
        }
      }

      const { seq } = beginWorkspaceRequest()
      openingWorkspaceCountRef.current += 1
      setIsLoadingWorkspace(true)
      // Clear active file and document session before restoring Workspace B so same-path files reload cleanly (H4).
      clearActiveDocument()
      setLastSyncedAt(null)
      try {
        const opened = await api.openWorkspace(dirPath)
        if (!isMountedRef.current || seq !== workspaceRequestSeqRef.current) {
          return
        }
        applyWorkspaceState(opened)
        await restoreLastFileForWorkspace(opened, seq, openOptions?.initialFilePath)
      } catch (openError) {
        if (isMountedRef.current && seq === workspaceRequestSeqRef.current) {
          const message = openError instanceof Error ? openError.message : "Unable to open workspace"
          setError(message)
          throw new Error(message, { cause: openError })
        }
      } finally {
        openingWorkspaceCountRef.current = Math.max(0, openingWorkspaceCountRef.current - 1)
        if (isMountedRef.current && seq === workspaceRequestSeqRef.current) {
          setIsLoadingWorkspace(false)
        }
      }
    },
    [api, applyWorkspaceState, beginWorkspaceRequest, clearActiveDocument, documentSession, restoreLastFileForWorkspace]
  )

  const initializeWorkspace = useCallback(async (): Promise<void> => {
    setError(null)
    setIsInitializingWorkspace(true)
    const expectedWorkspacePath = workspacePathRef.current
    try {
      const initializedState = await api.initializeWorkspace()
      if (!isMountedRef.current || workspacePathRef.current !== expectedWorkspacePath) {
        return
      }
      applyWorkspaceState(initializedState)
    } catch (initError) {
      if (isMountedRef.current) {
        const message = initError instanceof Error ? initError.message : "Unable to initialize workspace"
        setError(message)
        throw new Error(message, { cause: initError })
      }
    } finally {
      if (isMountedRef.current) {
        setIsInitializingWorkspace(false)
      }
    }
  }, [api, applyWorkspaceState])

  const refreshWorkspaceInternal = useCallback(
    async (externalEvents?: readonly WorkspaceChangeItem[]): Promise<void> => {
      if (openingWorkspaceCountRef.current > 0) {
        return
      }
      const { seq, controller } = beginWorkspaceRequest()
      try {
        const nextState = await api.getWorkspace(controller.signal)
        if (!isMountedRef.current || controller.signal.aborted || seq !== workspaceRequestSeqRef.current) {
          return
        }
        applyWorkspaceState(nextState)

        // Prune open tabs and recent files that vanished externally on disk.
        const prevTabs = openTabsRef.current
        const validTabs = prevTabs.filter(tabPath => findNodeInTree(nextState.tree, tabPath)?.kind === "file")
        if (validTabs.length !== prevTabs.length) {
          commitOpenTabs(validTabs)
        }

        const prevRecents = recentFilePathsRef.current
        const validRecents = prevRecents.filter(
          recentPath => findNodeInTree(nextState.tree, recentPath)?.kind === "file"
        )
        if (validRecents.length !== prevRecents.length) {
          commitRecentFiles(validRecents)
        }

        const currentActive = activeFilePathRef.current
        const currentWorkspacePath = nextState.workspace?.path ?? workspacePathRef.current
        if (currentActive) {
          const existingNode = findNodeInTree(nextState.tree, currentActive)
          if (existingNode?.kind === "file") {
            const activeEvent = externalEvents?.find(event => event.path === currentActive)
            const shouldReloadActive =
              externalEvents === undefined ||
              externalEvents.length === 0 ||
              (activeEvent !== undefined &&
                !(currentWorkspacePath && documentSession.consumeSelfWriteEcho(currentWorkspacePath, currentActive)))

            if (shouldReloadActive) {
              await loadFile(currentActive, {
                silent: true,
                workspacePath: currentWorkspacePath,
                externalReload: true,
              })
            } else if (externalEvents && externalEvents.length > 0) {
              const otherPaths = externalEvents.map(event => event.path).filter(p => p !== currentActive)
              if (otherPaths.length > 0) {
                onExternalFileChangedRef.current?.(otherPaths)
              }
            }
          } else {
            const closedIdx = prevTabs.indexOf(currentActive)
            const fallbackTab =
              validTabs.length > 0 ? (validTabs[Math.min(Math.max(0, closedIdx), validTabs.length - 1)] ?? null) : null
            if (fallbackTab) {
              await loadFile(fallbackTab, { silent: true, workspacePath: currentWorkspacePath })
            } else {
              clearActiveDocument()
              if (workspacePathRef.current) {
                persistWorkspaceUiPatch(workspacePathRef.current, { lastActiveFilePath: null })
              }
            }
          }
        }
      } catch (refreshError) {
        if (!isMountedRef.current || controller.signal.aborted || seq !== workspaceRequestSeqRef.current) {
          return
        }
        setError(refreshError instanceof Error ? refreshError.message : "Failed to refresh workspace")
      }
    },
    [
      api,
      applyWorkspaceState,
      beginWorkspaceRequest,
      clearActiveDocument,
      commitOpenTabs,
      commitRecentFiles,
      documentSession,
      loadFile,
      persistWorkspaceUiPatch,
    ]
  )

  const refreshWorkspace = useCallback(async (): Promise<void> => {
    await refreshWorkspaceInternal()
  }, [refreshWorkspaceInternal])

  const handleSseReconnect = useCallback((): void => {
    if (openingWorkspaceCountRef.current === 0) {
      void refreshWorkspaceInternal()
    }
  }, [refreshWorkspaceInternal])

  useSseReconnect(handleSseReconnect)

  const selectFile = useCallback(
    async (filePath: string): Promise<void> => {
      if (
        activeFilePathRef.current === filePath &&
        (isImageFilePath(filePath) || documentSession.getSnapshot().key?.filePath === filePath)
      ) {
        return
      }
      if (documentSession.getSnapshot().key !== null) {
        const flushResult = await documentSession.flush({ saveSource: "autosave" })
        if (flushResult.status === "conflict") {
          const message = "Resolve external file conflict before switching files."
          setError(message)
          throw new Error(message)
        }
        if (flushResult.status === "error") {
          const message = `Could not save active file before switching: ${flushResult.error.message}`
          setError(message)
          throw new Error(message, { cause: flushResult.error })
        }
      }
      await loadFile(filePath)
    },
    [documentSession, loadFile]
  )

  const closeTab = useCallback(
    async (filePath: string): Promise<void> => {
      const currentTabs = openTabsRef.current
      const closedIndex = currentTabs.indexOf(filePath)
      if (closedIndex === -1) {
        return
      }
      const nextTabs = currentTabs.filter(item => item !== filePath)
      commitOpenTabs(nextTabs)

      if (activeFilePathRef.current !== filePath) {
        return
      }

      if (nextTabs.length === 0) {
        clearActiveDocument()
        setLastSyncedAt(null)
        if (workspacePathRef.current) {
          persistWorkspaceUiPatch(workspacePathRef.current, {
            openTabs: [],
            lastActiveFilePath: null,
          })
        }
        return
      }

      const nextActive = nextTabs[Math.min(closedIndex, nextTabs.length - 1)] ?? nextTabs[0]
      if (nextActive) {
        await loadFile(nextActive)
      }
    },
    [clearActiveDocument, commitOpenTabs, loadFile, persistWorkspaceUiPatch]
  )

  const closeOtherTabs = useCallback(
    async (keepPath: string): Promise<void> => {
      commitOpenTabs([keepPath])
      if (activeFilePathRef.current !== keepPath) {
        await loadFile(keepPath)
      }
    },
    [commitOpenTabs, loadFile]
  )

  const closeAllTabs = useCallback((): void => {
    commitOpenTabs([], undefined, false)
    clearActiveDocument()
    setLastSyncedAt(null)
    if (workspacePathRef.current) {
      persistWorkspaceUiPatch(workspacePathRef.current, {
        openTabs: [],
        lastActiveFilePath: null,
      })
    }
  }, [clearActiveDocument, commitOpenTabs, persistWorkspaceUiPatch])

  const saveFile = useCallback(
    async (filePath: string, content: string, writeOptions?: WriteFileApiOptions): Promise<WorkspaceFileResponse> => {
      const wsPath = writeOptions?.workspacePath ?? workspacePathRef.current ?? undefined
      const saved = await api.writeFile(filePath, content, {
        ...writeOptions,
        ...(wsPath ? { workspacePath: wsPath } : {}),
      })
      if (activeFilePathRef.current === saved.path) {
        activeFileHashRef.current = saved.hash
        setActiveFile(saved)
      }
      return saved
    },
    [api]
  )

  const acceptDiskFile = useCallback((file: WorkspaceFileResponse): void => {
    if (activeFilePathRef.current === file.path) {
      activeFileHashRef.current = file.hash
      setActiveFile(file)
      setLastSyncedAt(new Date().toISOString())
    }
  }, [])

  const createFile = useCallback(
    async (filePath: string, content = ""): Promise<void> => {
      const normalized = filePath.trim().replace(/^\/+/, "")
      const targetPath = normalized.toLowerCase().endsWith(".md") ? normalized : `${normalized}.md`
      setError(null)
      if (documentSession.getSnapshot().key !== null) {
        const flushResult = await documentSession.flush({ saveSource: "autosave" })
        if (flushResult.status === "conflict") {
          const message = "Resolve external file conflict before creating a new file."
          setError(message)
          throw new Error(message)
        }
        if (flushResult.status === "error") {
          const message = `Could not save active file before creating a new file: ${flushResult.error.message}`
          setError(message)
          throw new Error(message, { cause: flushResult.error })
        }
      }
      // Invalidate any older in-flight loadFile before creating and activating the new file.
      fileAbortRef.current?.abort()
      const fileSeq = ++fileRequestSeqRef.current
      setIsLoadingFile(false)
      const expectedWorkspacePath = workspacePathRef.current
      const wsSeq = workspaceRequestSeqRef.current

      const created = await api.createFile(targetPath, content)
      const nextState = await api.getWorkspace()
      if (
        !isMountedRef.current ||
        wsSeq !== workspaceRequestSeqRef.current ||
        workspacePathRef.current !== expectedWorkspacePath
      ) {
        return
      }
      applyWorkspaceState(nextState)
      if (fileSeq !== fileRequestSeqRef.current) {
        return
      }
      const wsPath = nextState.workspace?.path ?? workspacePathRef.current
      if (wsPath) {
        documentSession.open({ workspacePath: wsPath, filePath: created.path }, created)
      }
      activeFilePathRef.current = created.path
      activeFileHashRef.current = created.hash
      setActiveFilePath(created.path)
      setActiveFile(created)
      recordFileActivated(created.path, wsPath)
    },
    [api, applyWorkspaceState, documentSession, recordFileActivated]
  )

  const createFolder = useCallback(
    async (folderPath: string): Promise<void> => {
      const normalized = folderPath.trim().replace(/^\/+/, "").replace(/\/+$/, "")
      setError(null)
      const expectedWorkspacePath = workspacePathRef.current
      const wsSeq = workspaceRequestSeqRef.current
      await api.createFolder(normalized)
      const nextState = await api.getWorkspace()
      if (
        !isMountedRef.current ||
        wsSeq !== workspaceRequestSeqRef.current ||
        workspacePathRef.current !== expectedWorkspacePath
      ) {
        return
      }
      applyWorkspaceState(nextState)
    },
    [api, applyWorkspaceState]
  )

  const remapTabsAfterMove = useCallback(
    (fromPath: string, toPath: string): void => {
      const remappedTabs = openTabsRef.current.map(tab => remapPath(tab, fromPath, toPath))
      commitOpenTabs(remappedTabs)
      const remappedRecents = recentFilePathsRef.current.map(item => remapPath(item, fromPath, toPath))
      commitRecentFiles(remappedRecents)
    },
    [commitOpenTabs, commitRecentFiles]
  )

  const flushAndRemapMove = useCallback(
    async (fromPath: string, toPath: string): Promise<void> => {
      const currentActive = activeFilePathRef.current
      const affectsActive = Boolean(currentActive && isEntryOrDescendant(currentActive, fromPath))
      const affectsActiveDocument = Boolean(affectsActive && currentActive && !isImageFilePath(currentActive))

      if (affectsActiveDocument) {
        // Flush dirty buffer before renaming/moving on disk so unsaved keystrokes are preserved (§6-C3).
        const flushResult = await documentSession.flush({ saveSource: "autosave" })
        if (flushResult.status === "conflict") {
          throw new Error("Resolve external file conflict before renaming or moving this file.")
        }
        if (flushResult.status === "error") {
          throw new Error(`Could not save edits before moving: ${flushResult.error.message}`, {
            cause: flushResult.error,
          })
        }
      }

      await api.moveEntry(fromPath, toPath)
      remapTabsAfterMove(fromPath, toPath)

      if (affectsActive && currentActive) {
        const remapped = remapPath(currentActive, fromPath, toPath)
        if (affectsActiveDocument) {
          documentSession.remapPath(fromPath, toPath)
        }
        activeFilePathRef.current = remapped
        setActiveFilePath(remapped)
        setActiveFile(prev => (prev ? { ...prev, path: remapped } : prev))
        if (workspacePathRef.current) {
          persistWorkspaceUiPatch(workspacePathRef.current, { lastActiveFilePath: remapped })
        }
      }

      const nextState = await api.getWorkspace()
      applyWorkspaceState(nextState, { persistLastWorkspace: false })
    },
    [api, applyWorkspaceState, documentSession, persistWorkspaceUiPatch, remapTabsAfterMove]
  )

  const renameEntry = useCallback(
    async (oldPath: string, newName: string): Promise<void> => {
      const cleaned = newName.trim().replace(/[/\\]/g, "")
      if (!cleaned) {
        return
      }

      const existingNode = findNodeInTree(treeRef.current, oldPath)
      let finalName = cleaned
      if (existingNode?.kind === "file") {
        if (isImageFilePath(oldPath)) {
          if (!isImageFilePath(cleaned)) {
            const dotIndex = oldPath.lastIndexOf(".")
            const originalExt = dotIndex === -1 ? "" : oldPath.slice(dotIndex)
            finalName = `${cleaned}${originalExt}`
          }
        } else if (!cleaned.toLowerCase().endsWith(".md") && !cleaned.toLowerCase().endsWith(".markdown")) {
          finalName = `${cleaned}.md`
        }
      }
      const parent = getParentPosixPath(oldPath)
      const nextPath = parent ? `${parent}/${finalName}` : finalName

      if (nextPath === oldPath) {
        return
      }

      setError(null)
      try {
        await flushAndRemapMove(oldPath, nextPath)
      } catch (renameError) {
        const message = renameError instanceof Error ? renameError.message : "Failed to rename entry"
        setError(message)
        throw new Error(message, { cause: renameError })
      }
    },
    [flushAndRemapMove]
  )

  const moveEntry = useCallback(
    async (fromPath: string, targetFolderPath: string | null): Promise<void> => {
      const base = getBasename(fromPath)
      const toPath = targetFolderPath ? `${targetFolderPath}/${base}` : base
      if (fromPath === toPath) {
        return
      }

      setError(null)
      try {
        await flushAndRemapMove(fromPath, toPath)
      } catch (moveError) {
        const message = moveError instanceof Error ? moveError.message : "Failed to move entry"
        setError(message)
        throw new Error(message, { cause: moveError })
      }
    },
    [flushAndRemapMove]
  )

  const deleteEntry = useCallback(
    async (entryPath: string): Promise<void> => {
      setError(null)
      try {
        await api.deleteEntry(entryPath)

        const prevTabs = openTabsRef.current
        const nextTabs = prevTabs.filter(tab => !isEntryOrDescendant(tab, entryPath))
        commitOpenTabs(nextTabs)
        commitRecentFiles(recentFilePathsRef.current.filter(item => !isEntryOrDescendant(item, entryPath)))

        const currentActive = activeFilePathRef.current
        const nextState = await api.getWorkspace()
        applyWorkspaceState(nextState)

        if (currentActive && isEntryOrDescendant(currentActive, entryPath)) {
          const closedIdx = prevTabs.indexOf(currentActive)
          const fallbackTab =
            nextTabs.length > 0 ? (nextTabs[Math.min(Math.max(0, closedIdx), nextTabs.length - 1)] ?? null) : null
          if (fallbackTab) {
            await loadFile(fallbackTab)
          } else {
            clearActiveDocument()
            if (workspacePathRef.current) {
              persistWorkspaceUiPatch(workspacePathRef.current, { lastActiveFilePath: null })
            }
          }
        }
      } catch (deleteError) {
        const message = deleteError instanceof Error ? deleteError.message : "Failed to delete entry"
        setError(message)
        throw new Error(message, { cause: deleteError })
      }
    },
    [
      api,
      applyWorkspaceState,
      clearActiveDocument,
      commitOpenTabs,
      commitRecentFiles,
      loadFile,
      persistWorkspaceUiPatch,
    ]
  )

  const handleWorkspaceChanged = useCallback(
    (payload: SseWorkspaceChangedPayload): void => {
      const currentWorkspacePath = workspacePathRef.current
      if (!currentWorkspacePath || payload.workspacePath !== currentWorkspacePath) {
        return
      }

      const events = payload.events
      const hasTreeMutation =
        events.length === 0 ||
        events.some(
          event =>
            event.type === "add" || event.type === "unlink" || event.type === "addDir" || event.type === "unlinkDir"
        )

      if (hasTreeMutation) {
        void refreshWorkspaceInternal(events)
        return
      }

      // Content-only change events: avoid refetching the workspace tree and suppress self-write echoes (NEW-5).
      const currentActive = activeFilePathRef.current
      const otherChangedPaths: string[] = []
      let shouldReloadActive = false

      for (const event of events) {
        if (event.path === currentActive) {
          if (isImageFilePath(event.path)) {
            continue
          }
          if (documentSession.consumeSelfWriteEcho(currentWorkspacePath, event.path)) {
            continue
          }
          shouldReloadActive = true
        } else {
          otherChangedPaths.push(event.path)
        }
      }

      if (shouldReloadActive && currentActive) {
        void loadFile(currentActive, {
          silent: true,
          workspacePath: currentWorkspacePath,
          externalReload: true,
        })
      }
      if (otherChangedPaths.length > 0) {
        onExternalFileChangedRef.current?.(otherChangedPaths)
      }
    },
    [documentSession, loadFile, refreshWorkspaceInternal]
  )

  const handleWorkspaceInitialized = useCallback((payload: SseWorkspaceInitializedPayload): void => {
    if (!workspacePathRef.current || payload.workspace.path !== workspacePathRef.current) {
      return
    }
    setWorkspace(payload.workspace)
  }, [])

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  return {
    workspace,
    tree,
    recents,
    openTabs,
    recentFilePaths,
    workspaceVersion,
    activeFilePath,
    activeFile,
    documentSession,
    lastSyncedAt,
    isLoadingWorkspace,
    isInitializingWorkspace,
    isLoadingFile,
    error,
    openWorkspace,
    initializeWorkspace,
    refreshWorkspace,
    selectFile,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    saveFile,
    acceptDiskFile,
    createFile,
    createFolder,
    renameEntry,
    moveEntry,
    deleteEntry,
    handleWorkspaceChanged,
    handleWorkspaceInitialized,
    clearError,
  }
}
