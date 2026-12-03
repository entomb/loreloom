import { useCallback, useEffect, useRef, useState } from "react"
import type { SseWorkspaceChangedPayload, WorkspaceFileResponse, WorkspaceStateResponse } from "@shared/api-contracts"
import type { RecentWorkspace, WorkspaceInfo, WorkspaceTreeNode } from "@shared/domain-types"
import type { WriteFileApiOptions } from "@/lib/api"
import { loreloomApi } from "@/lib/api"

const LAST_WORKSPACE_STORAGE_KEY = "loreloom:last-workspace"
const LAST_FILE_KEY_PREFIX = "loreloom:last-file:"
const OPEN_TABS_KEY_PREFIX = "loreloom:open-tabs:"
const RECENT_FILES_KEY_PREFIX = "loreloom:recent-files:"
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

function getBasename(entryPath: string): string {
  const slashIndex = entryPath.lastIndexOf("/")
  return slashIndex === -1 ? entryPath : entryPath.slice(slashIndex + 1)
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

function readStoredString(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStoredString(key: string, value: string | null): void {
  try {
    if (value === null) {
      window.localStorage.removeItem(key)
    } else {
      window.localStorage.setItem(key, value)
    }
  } catch {
    // Ignore storage quota / privacy-mode failures.
  }
}

function readStoredStringArray(key: string): string[] {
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

function writeStoredStringArray(key: string, values: readonly string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(values))
  } catch {
    // Ignore storage quota / privacy-mode failures.
  }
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
  lastSyncedAt: string | null
  isLoadingWorkspace: boolean
  isLoadingFile: boolean
  error: string | null
  openWorkspace: (dirPath: string) => Promise<void>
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
  clearError: () => void
}

/**
 * Coordinates open workspace state, auto-reopen on page reload, multi-file editor tabs,
 * file CRUD operations, active Markdown document loading, and live SSE workspace refresh.
 */
export function useWorkspace(): WorkspaceController {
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
  const [isLoadingFile, setIsLoadingFile] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const workspacePathRef = useRef<string | null>(null)
  const openTabsRef = useRef<string[]>([])
  const recentFilePathsRef = useRef<string[]>([])
  const activeFilePathRef = useRef<string | null>(null)
  const activeFileHashRef = useRef<string | null>(null)
  const fileRequestSeqRef = useRef(0)

  useEffect(() => {
    workspacePathRef.current = workspace?.path ?? null
    openTabsRef.current = openTabs
    recentFilePathsRef.current = recentFilePaths
    activeFilePathRef.current = activeFilePath
    activeFileHashRef.current = activeFile?.hash ?? null
  }, [activeFile?.hash, activeFilePath, openTabs, recentFilePaths, workspace?.path])

  const commitOpenTabs = useCallback((nextTabs: string[], workspacePathOverride?: string | null): void => {
    const deduped = dedupePaths(nextTabs)
    openTabsRef.current = deduped
    setOpenTabs(deduped)
    const wsPath = workspacePathOverride !== undefined ? workspacePathOverride : workspacePathRef.current
    if (wsPath) {
      writeStoredStringArray(`${OPEN_TABS_KEY_PREFIX}${wsPath}`, deduped)
    }
  }, [])

  const commitRecentFiles = useCallback((nextRecents: string[], workspacePathOverride?: string | null): void => {
    const deduped = dedupePaths(nextRecents).slice(0, MAX_RECENT_FILES)
    recentFilePathsRef.current = deduped
    setRecentFilePaths(deduped)
    const wsPath = workspacePathOverride !== undefined ? workspacePathOverride : workspacePathRef.current
    if (wsPath) {
      writeStoredStringArray(`${RECENT_FILES_KEY_PREFIX}${wsPath}`, deduped)
    }
  }, [])

  const recordFileActivated = useCallback(
    (filePath: string, workspacePathOverride?: string | null): void => {
      const currentTabs = openTabsRef.current
      if (!currentTabs.includes(filePath)) {
        commitOpenTabs([...currentTabs, filePath], workspacePathOverride)
      }
      const nextRecents = [filePath, ...recentFilePathsRef.current.filter(item => item !== filePath)]
      commitRecentFiles(nextRecents, workspacePathOverride)
      const wsPath = workspacePathOverride !== undefined ? workspacePathOverride : workspacePathRef.current
      if (wsPath) {
        writeStoredString(`${LAST_FILE_KEY_PREFIX}${wsPath}`, filePath)
      }
    },
    [commitOpenTabs, commitRecentFiles]
  )

  const loadFile = useCallback(
    async (filePath: string, options: { silent?: boolean; workspacePath?: string | null } = {}): Promise<void> => {
      const requestSeq = ++fileRequestSeqRef.current
      if (!options.silent) {
        setIsLoadingFile(true)
      }

      try {
        const loaded = await loreloomApi.readFile(filePath)
        if (requestSeq !== fileRequestSeqRef.current) {
          return
        }
        const hashChanged = activeFileHashRef.current !== null && activeFileHashRef.current !== loaded.hash
        activeFilePathRef.current = loaded.path
        activeFileHashRef.current = loaded.hash
        setActiveFilePath(loaded.path)
        setActiveFile(loaded)
        recordFileActivated(loaded.path, options.workspacePath)
        if (options.silent && hashChanged) {
          setLastSyncedAt(new Date().toISOString())
        }
        setError(null)
      } catch (loadError) {
        if (requestSeq !== fileRequestSeqRef.current) {
          return
        }
        setError(loadError instanceof Error ? loadError.message : "Failed to load file")
      } finally {
        if (requestSeq === fileRequestSeqRef.current && !options.silent) {
          setIsLoadingFile(false)
        }
      }
    },
    [recordFileActivated]
  )

  const applyWorkspaceState = useCallback((state: WorkspaceStateResponse) => {
    workspacePathRef.current = state.workspace?.path ?? null
    setWorkspace(state.workspace)
    setTree(state.tree)
    setRecents(state.recents)
    setWorkspaceVersion(version => version + 1)
    if (state.workspace) {
      writeStoredString(LAST_WORKSPACE_STORAGE_KEY, state.workspace.path)
    }
  }, [])

  const restoreLastFileForWorkspace = useCallback(
    async (state: WorkspaceStateResponse): Promise<void> => {
      if (!state.workspace) {
        commitOpenTabs([], null)
        commitRecentFiles([], null)
        activeFilePathRef.current = null
        activeFileHashRef.current = null
        setActiveFilePath(null)
        setActiveFile(null)
        return
      }

      const wsPath = state.workspace.path
      const storedTabs = readStoredStringArray(`${OPEN_TABS_KEY_PREFIX}${wsPath}`).filter(
        tabPath => findNodeInTree(state.tree, tabPath)?.kind === "file"
      )
      const storedRecents = readStoredStringArray(`${RECENT_FILES_KEY_PREFIX}${wsPath}`).filter(
        recentPath => findNodeInTree(state.tree, recentPath)?.kind === "file"
      )

      const savedFilePath = readStoredString(`${LAST_FILE_KEY_PREFIX}${wsPath}`)
      const validSavedFile =
        savedFilePath && findNodeInTree(state.tree, savedFilePath)?.kind === "file" ? savedFilePath : null

      const initialTabs =
        validSavedFile && !storedTabs.includes(validSavedFile) ? [...storedTabs, validSavedFile] : storedTabs
      commitOpenTabs(initialTabs, wsPath)
      commitRecentFiles(storedRecents, wsPath)

      const targetToOpen = validSavedFile ?? initialTabs[0] ?? null
      if (targetToOpen) {
        await loadFile(targetToOpen, { workspacePath: wsPath })
        return
      }

      activeFilePathRef.current = null
      activeFileHashRef.current = null
      setActiveFilePath(null)
      setActiveFile(null)
    },
    [commitOpenTabs, commitRecentFiles, loadFile]
  )

  useEffect(() => {
    let cancelled = false

    const bootstrapWorkspace = async (): Promise<void> => {
      setIsLoadingWorkspace(true)
      try {
        const initialState = await loreloomApi.getWorkspace()
        if (cancelled) {
          return
        }

        if (initialState.workspace) {
          applyWorkspaceState(initialState)
          await restoreLastFileForWorkspace(initialState)
          return
        }

        // Auto-reopen the last workspace saved in localStorage (or server recents fallback).
        const savedPath = readStoredString(LAST_WORKSPACE_STORAGE_KEY) ?? initialState.recents[0]?.path ?? null
        if (savedPath) {
          try {
            const reopened = await loreloomApi.openWorkspace(savedPath)
            if (cancelled) {
              return
            }
            applyWorkspaceState(reopened)
            await restoreLastFileForWorkspace(reopened)
            return
          } catch {
            // Saved folder may have been moved or deleted; fall back gracefully to picker state.
            writeStoredString(LAST_WORKSPACE_STORAGE_KEY, null)
          }
        }

        applyWorkspaceState(initialState)
      } catch (bootError) {
        if (!cancelled) {
          setError(bootError instanceof Error ? bootError.message : "Failed to initialize workspace")
        }
      } finally {
        if (!cancelled) {
          setIsLoadingWorkspace(false)
        }
      }
    }

    void bootstrapWorkspace()
    return () => {
      cancelled = true
    }
  }, [applyWorkspaceState, restoreLastFileForWorkspace])

  const openWorkspace = useCallback(
    async (dirPath: string): Promise<void> => {
      setIsLoadingWorkspace(true)
      setError(null)
      try {
        const opened = await loreloomApi.openWorkspace(dirPath)
        applyWorkspaceState(opened)
        setLastSyncedAt(null)
        await restoreLastFileForWorkspace(opened)
      } catch (openError) {
        const message = openError instanceof Error ? openError.message : "Unable to open workspace"
        setError(message)
        throw new Error(message, { cause: openError })
      } finally {
        setIsLoadingWorkspace(false)
      }
    },
    [applyWorkspaceState, restoreLastFileForWorkspace]
  )

  const refreshWorkspace = useCallback(async (): Promise<void> => {
    try {
      const nextState = await loreloomApi.getWorkspace()
      applyWorkspaceState(nextState)

      // Prune open tabs and recent files that vanished externally on disk.
      const prevTabs = openTabsRef.current
      const validTabs = prevTabs.filter(tabPath => findNodeInTree(nextState.tree, tabPath)?.kind === "file")
      if (validTabs.length !== prevTabs.length) {
        commitOpenTabs(validTabs)
      }

      const prevRecents = recentFilePathsRef.current
      const validRecents = prevRecents.filter(recentPath => findNodeInTree(nextState.tree, recentPath)?.kind === "file")
      if (validRecents.length !== prevRecents.length) {
        commitRecentFiles(validRecents)
      }

      const currentActive = activeFilePathRef.current
      if (currentActive) {
        const existingNode = findNodeInTree(nextState.tree, currentActive)
        if (existingNode?.kind === "file") {
          await loadFile(currentActive, { silent: true })
        } else {
          const closedIdx = prevTabs.indexOf(currentActive)
          const fallbackTab =
            validTabs.length > 0 ? (validTabs[Math.min(Math.max(0, closedIdx), validTabs.length - 1)] ?? null) : null
          if (fallbackTab) {
            await loadFile(fallbackTab, { silent: true })
          } else {
            activeFilePathRef.current = null
            activeFileHashRef.current = null
            setActiveFilePath(null)
            setActiveFile(null)
            if (workspacePathRef.current) {
              writeStoredString(`${LAST_FILE_KEY_PREFIX}${workspacePathRef.current}`, null)
            }
          }
        }
      }
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : "Failed to refresh workspace")
    }
  }, [applyWorkspaceState, commitOpenTabs, commitRecentFiles, loadFile])

  const selectFile = useCallback(
    async (filePath: string): Promise<void> => {
      await loadFile(filePath)
    },
    [loadFile]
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
        fileRequestSeqRef.current += 1
        activeFilePathRef.current = null
        activeFileHashRef.current = null
        setActiveFilePath(null)
        setActiveFile(null)
        setLastSyncedAt(null)
        if (workspacePathRef.current) {
          writeStoredString(`${LAST_FILE_KEY_PREFIX}${workspacePathRef.current}`, null)
        }
        return
      }

      const nextActive = nextTabs[Math.min(closedIndex, nextTabs.length - 1)] ?? nextTabs[0]
      if (nextActive) {
        await loadFile(nextActive)
      }
    },
    [commitOpenTabs, loadFile]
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
    fileRequestSeqRef.current += 1
    commitOpenTabs([])
    activeFilePathRef.current = null
    activeFileHashRef.current = null
    setActiveFilePath(null)
    setActiveFile(null)
    setLastSyncedAt(null)
    if (workspacePathRef.current) {
      writeStoredString(`${LAST_FILE_KEY_PREFIX}${workspacePathRef.current}`, null)
    }
  }, [commitOpenTabs])

  const saveFile = useCallback(
    async (filePath: string, content: string, options?: WriteFileApiOptions): Promise<WorkspaceFileResponse> => {
      const saved = await loreloomApi.writeFile(filePath, content, options)
      if (activeFilePathRef.current === saved.path) {
        activeFileHashRef.current = saved.hash
        setActiveFile(saved)
      }
      return saved
    },
    []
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
      const created = await loreloomApi.createFile(targetPath, content)
      const nextState = await loreloomApi.getWorkspace()
      applyWorkspaceState(nextState)
      activeFilePathRef.current = created.path
      activeFileHashRef.current = created.hash
      setActiveFilePath(created.path)
      setActiveFile(created)
      recordFileActivated(created.path)
    },
    [applyWorkspaceState, recordFileActivated]
  )

  const createFolder = useCallback(
    async (folderPath: string): Promise<void> => {
      const normalized = folderPath.trim().replace(/^\/+/, "").replace(/\/+$/, "")
      setError(null)
      await loreloomApi.createFolder(normalized)
      const nextState = await loreloomApi.getWorkspace()
      applyWorkspaceState(nextState)
    },
    [applyWorkspaceState]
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

  const renameEntry = useCallback(
    async (oldPath: string, newName: string): Promise<void> => {
      const cleaned = newName.trim().replace(/[/\\]/g, "")
      if (!cleaned) {
        return
      }

      const existingNode = findNodeInTree(tree, oldPath)
      const finalName =
        existingNode?.kind === "file" && !cleaned.toLowerCase().endsWith(".md") ? `${cleaned}.md` : cleaned
      const parent = getParentPosixPath(oldPath)
      const nextPath = parent ? `${parent}/${finalName}` : finalName

      if (nextPath === oldPath) {
        return
      }

      setError(null)
      try {
        await loreloomApi.moveEntry(oldPath, nextPath)
        remapTabsAfterMove(oldPath, nextPath)
        const nextState = await loreloomApi.getWorkspace()
        applyWorkspaceState(nextState)

        const currentActive = activeFilePathRef.current
        if (currentActive === oldPath) {
          await loadFile(nextPath, { silent: true })
        } else if (currentActive?.startsWith(`${oldPath}/`)) {
          const remapped = `${nextPath}/${currentActive.slice(oldPath.length + 1)}`
          await loadFile(remapped, { silent: true })
        }
      } catch (renameError) {
        const message = renameError instanceof Error ? renameError.message : "Failed to rename entry"
        setError(message)
        throw new Error(message, { cause: renameError })
      }
    },
    [applyWorkspaceState, loadFile, remapTabsAfterMove, tree]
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
        await loreloomApi.moveEntry(fromPath, toPath)
        remapTabsAfterMove(fromPath, toPath)
        const nextState = await loreloomApi.getWorkspace()
        applyWorkspaceState(nextState)

        const currentActive = activeFilePathRef.current
        if (currentActive === fromPath) {
          await loadFile(toPath, { silent: true })
        } else if (currentActive?.startsWith(`${fromPath}/`)) {
          const remapped = `${toPath}/${currentActive.slice(fromPath.length + 1)}`
          await loadFile(remapped, { silent: true })
        }
      } catch (moveError) {
        const message = moveError instanceof Error ? moveError.message : "Failed to move entry"
        setError(message)
        throw new Error(message, { cause: moveError })
      }
    },
    [applyWorkspaceState, loadFile, remapTabsAfterMove]
  )

  const deleteEntry = useCallback(
    async (entryPath: string): Promise<void> => {
      setError(null)
      try {
        await loreloomApi.deleteEntry(entryPath)

        const prevTabs = openTabsRef.current
        const nextTabs = prevTabs.filter(tab => !isEntryOrDescendant(tab, entryPath))
        commitOpenTabs(nextTabs)
        commitRecentFiles(recentFilePathsRef.current.filter(item => !isEntryOrDescendant(item, entryPath)))

        const currentActive = activeFilePathRef.current
        const nextState = await loreloomApi.getWorkspace()
        applyWorkspaceState(nextState)

        if (currentActive && isEntryOrDescendant(currentActive, entryPath)) {
          const closedIdx = prevTabs.indexOf(currentActive)
          const fallbackTab =
            nextTabs.length > 0 ? (nextTabs[Math.min(Math.max(0, closedIdx), nextTabs.length - 1)] ?? null) : null
          if (fallbackTab) {
            await loadFile(fallbackTab)
          } else {
            activeFilePathRef.current = null
            activeFileHashRef.current = null
            setActiveFilePath(null)
            setActiveFile(null)
            if (workspacePathRef.current) {
              writeStoredString(`${LAST_FILE_KEY_PREFIX}${workspacePathRef.current}`, null)
            }
          }
        }
      } catch (deleteError) {
        const message = deleteError instanceof Error ? deleteError.message : "Failed to delete entry"
        setError(message)
        throw new Error(message, { cause: deleteError })
      }
    },
    [applyWorkspaceState, commitOpenTabs, commitRecentFiles, loadFile]
  )

  const handleWorkspaceChanged = useCallback(
    (payload: SseWorkspaceChangedPayload): void => {
      if (!workspacePathRef.current || payload.workspacePath !== workspacePathRef.current) {
        return
      }
      void refreshWorkspace()
    },
    [refreshWorkspace]
  )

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
    lastSyncedAt,
    isLoadingWorkspace,
    isLoadingFile,
    error,
    openWorkspace,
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
    clearError,
  }
}
