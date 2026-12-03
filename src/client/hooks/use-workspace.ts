import { useCallback, useEffect, useRef, useState } from "react"
import type { SseWorkspaceChangedPayload, WorkspaceFileResponse, WorkspaceStateResponse } from "@shared/api-contracts"
import type { RecentWorkspace, WorkspaceInfo, WorkspaceTreeNode } from "@shared/domain-types"
import type { WriteFileApiOptions } from "@/lib/api"
import { loreloomApi } from "@/lib/api"

const LAST_WORKSPACE_STORAGE_KEY = "loreloom:last-workspace"
const LAST_FILE_KEY_PREFIX = "loreloom:last-file:"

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

export interface WorkspaceController {
  workspace: WorkspaceInfo | null
  tree: WorkspaceTreeNode[]
  recents: RecentWorkspace[]
  activeFilePath: string | null
  activeFile: WorkspaceFileResponse | null
  lastSyncedAt: string | null
  isLoadingWorkspace: boolean
  isLoadingFile: boolean
  error: string | null
  openWorkspace: (dirPath: string) => Promise<void>
  refreshWorkspace: () => Promise<void>
  selectFile: (filePath: string) => Promise<void>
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
 * Coordinates open workspace state, auto-reopen on page reload, file CRUD operations,
 * active Markdown document loading, and live SSE workspace refresh.
 */
export function useWorkspace(): WorkspaceController {
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null)
  const [tree, setTree] = useState<WorkspaceTreeNode[]>([])
  const [recents, setRecents] = useState<RecentWorkspace[]>([])
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null)
  const [activeFile, setActiveFile] = useState<WorkspaceFileResponse | null>(null)
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null)
  const [isLoadingWorkspace, setIsLoadingWorkspace] = useState(true)
  const [isLoadingFile, setIsLoadingFile] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const workspacePathRef = useRef<string | null>(null)
  const activeFilePathRef = useRef<string | null>(null)
  const activeFileHashRef = useRef<string | null>(null)
  const fileRequestSeqRef = useRef(0)

  useEffect(() => {
    workspacePathRef.current = workspace?.path ?? null
    activeFilePathRef.current = activeFilePath
    activeFileHashRef.current = activeFile?.hash ?? null
  }, [activeFile?.hash, activeFilePath, workspace?.path])

  const loadFile = useCallback(async (filePath: string, options: { silent?: boolean } = {}): Promise<void> => {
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
      setActiveFilePath(loaded.path)
      setActiveFile(loaded)
      if (workspacePathRef.current) {
        writeStoredString(`${LAST_FILE_KEY_PREFIX}${workspacePathRef.current}`, loaded.path)
      }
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
  }, [])

  const applyWorkspaceState = useCallback((state: WorkspaceStateResponse) => {
    setWorkspace(state.workspace)
    setTree(state.tree)
    setRecents(state.recents)
    if (state.workspace) {
      writeStoredString(LAST_WORKSPACE_STORAGE_KEY, state.workspace.path)
    }
  }, [])

  const restoreLastFileForWorkspace = useCallback(
    async (state: WorkspaceStateResponse): Promise<void> => {
      if (!state.workspace) {
        setActiveFilePath(null)
        setActiveFile(null)
        return
      }
      const savedFilePath = readStoredString(`${LAST_FILE_KEY_PREFIX}${state.workspace.path}`)
      if (savedFilePath) {
        const node = findNodeInTree(state.tree, savedFilePath)
        if (node?.kind === "file") {
          await loadFile(savedFilePath)
          return
        }
      }
      setActiveFilePath(null)
      setActiveFile(null)
    },
    [loadFile]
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

      const currentActive = activeFilePathRef.current
      if (currentActive) {
        const existingNode = findNodeInTree(nextState.tree, currentActive)
        if (existingNode?.kind === "file") {
          await loadFile(currentActive, { silent: true })
        } else {
          setActiveFilePath(null)
          setActiveFile(null)
        }
      }
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : "Failed to refresh workspace")
    }
  }, [applyWorkspaceState, loadFile])

  const selectFile = useCallback(
    async (filePath: string): Promise<void> => {
      await loadFile(filePath)
    },
    [loadFile]
  )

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
      setActiveFilePath(created.path)
      setActiveFile(created)
      if (workspacePathRef.current) {
        writeStoredString(`${LAST_FILE_KEY_PREFIX}${workspacePathRef.current}`, created.path)
      }
    },
    [applyWorkspaceState]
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
    [applyWorkspaceState, loadFile, tree]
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
    [applyWorkspaceState, loadFile]
  )

  const deleteEntry = useCallback(
    async (entryPath: string): Promise<void> => {
      setError(null)
      try {
        await loreloomApi.deleteEntry(entryPath)
        const currentActive = activeFilePathRef.current
        if (currentActive === entryPath || currentActive?.startsWith(`${entryPath}/`)) {
          setActiveFilePath(null)
          setActiveFile(null)
          if (workspacePathRef.current) {
            writeStoredString(`${LAST_FILE_KEY_PREFIX}${workspacePathRef.current}`, null)
          }
        }
        const nextState = await loreloomApi.getWorkspace()
        applyWorkspaceState(nextState)
      } catch (deleteError) {
        const message = deleteError instanceof Error ? deleteError.message : "Failed to delete entry"
        setError(message)
        throw new Error(message, { cause: deleteError })
      }
    },
    [applyWorkspaceState]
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
    activeFilePath,
    activeFile,
    lastSyncedAt,
    isLoadingWorkspace,
    isLoadingFile,
    error,
    openWorkspace,
    refreshWorkspace,
    selectFile,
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
