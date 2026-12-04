import type { MutableRefObject } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
  HistoryCheckpointResponse,
  HistoryDiffAgainst,
  HistoryDiffResponse,
  HistoryRestoreResponse,
  SseHistoryUpdatedPayload,
} from "@shared/api-contracts"
import type { HistoryEntry } from "@shared/domain-types"
import type { LoreloomTransport } from "@/lib/api"
import { useLoreloomApi } from "@/lib/api-context"

function buildHistoryKey(workspacePath: string | null, filePath: string | null): string | null {
  if (!filePath) {
    return null
  }
  return `${workspacePath ?? ""}\0${filePath}`
}

function abortControllerRef(ref: MutableRefObject<AbortController | null>): void {
  ref.current?.abort()
}

interface ExecuteHistoryListFetchParams {
  api: LoreloomTransport
  filePath: string
  targetKey: string
  preferredSha?: string
  listAbortRef: MutableRefObject<AbortController | null>
  listSeqRef: MutableRefObject<number>
  activeKeyRef: MutableRefObject<string | null>
  isMountedRef: MutableRefObject<boolean>
  onLoaded: (key: string, entries: HistoryEntry[], preferredSha?: string) => void
  onError: (key: string, message: string) => void
  onSettled: () => void
}

function executeHistoryListFetch({
  api,
  filePath,
  targetKey,
  preferredSha,
  listAbortRef,
  listSeqRef,
  activeKeyRef,
  isMountedRef,
  onLoaded,
  onError,
  onSettled,
}: ExecuteHistoryListFetchParams): { controller: AbortController; promise: Promise<void> } {
  listAbortRef.current?.abort()
  const controller = new AbortController()
  listAbortRef.current = controller
  const seq = ++listSeqRef.current
  const promise = (async () => {
    try {
      const response = await api.listHistory(filePath, 50, controller.signal)
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== listSeqRef.current ||
        activeKeyRef.current !== targetKey
      ) {
        return
      }
      onLoaded(targetKey, response.entries, preferredSha)
    } catch (loadError) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== listSeqRef.current ||
        activeKeyRef.current !== targetKey
      ) {
        return
      }
      onError(targetKey, loadError instanceof Error ? loadError.message : "Failed to load article history")
    } finally {
      if (isMountedRef.current && seq === listSeqRef.current) {
        onSettled()
      }
    }
  })()
  return { controller, promise }
}

export interface UseHistoryOptions {
  activeFilePath: string | null
  /** Active workspace path so cross-workspace same-path files reload cleanly. */
  workspacePath?: string | null
  isOpen: boolean
  onRestored?: (response: HistoryRestoreResponse) => void
}

export interface HistoryController {
  entries: HistoryEntry[]
  selectedSha: string | null
  against: HistoryDiffAgainst
  diff: HistoryDiffResponse | null
  isLoadingList: boolean
  isLoadingDiff: boolean
  isCreatingCheckpoint: boolean
  isRestoring: boolean
  error: string | null
  statusMessage: string | null
  selectSha: (sha: string | null) => void
  setAgainst: (against: HistoryDiffAgainst) => void
  refreshHistory: () => Promise<void>
  createCheckpoint: (message?: string) => Promise<HistoryCheckpointResponse | null>
  restoreRevision: (sha: string) => Promise<HistoryRestoreResponse | null>
  handleHistoryUpdated: (payload: SseHistoryUpdatedPayload) => void
  clearError: () => void
  clearStatusMessage: () => void
}

/**
 * Manages per-article isolated Git timeline loading, diff inspection (`parent` vs `current`),
 * manual checkpoints, non-destructive revision restores, and live SSE refreshes.
 */
export function useHistory({
  activeFilePath,
  workspacePath = null,
  isOpen,
  onRestored,
}: UseHistoryOptions): HistoryController {
  const api = useLoreloomApi()
  const activeKey = buildHistoryKey(workspacePath, activeFilePath)

  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const [selectedSha, setSelectedSha] = useState<string | null>(null)
  const [against, setAgainst] = useState<HistoryDiffAgainst>("parent")
  const [loadedDiffKey, setLoadedDiffKey] = useState<string | null>(null)
  const [diff, setDiff] = useState<HistoryDiffResponse | null>(null)
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null)
  const [isCreatingCheckpoint, setIsCreatingCheckpoint] = useState(false)
  const [isRestoring, setIsRestoring] = useState(false)
  const [errorState, setErrorState] = useState<{ key: string | null; message: string } | null>(null)
  const [statusMessage, setStatusMessage] = useState<{ key: string; text: string } | null>(null)

  const activeFilePathRef = useRef<string | null>(activeFilePath)
  const workspacePathRef = useRef<string | null>(workspacePath)
  const activeKeyRef = useRef<string | null>(activeKey)
  const isOpenRef = useRef(isOpen)
  const onRestoredRef = useRef(onRestored)
  const listSeqRef = useRef(0)
  const listAbortRef = useRef<AbortController | null>(null)
  const diffSeqRef = useRef(0)
  const diffAbortRef = useRef<AbortController | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      listSeqRef.current += 1
      diffSeqRef.current += 1
      abortControllerRef(listAbortRef)
      abortControllerRef(diffAbortRef)
    }
  }, [])

  useEffect(() => {
    activeFilePathRef.current = activeFilePath
    workspacePathRef.current = workspacePath
    activeKeyRef.current = activeKey
    isOpenRef.current = isOpen
    onRestoredRef.current = onRestored
  }, [activeFilePath, activeKey, isOpen, onRestored, workspacePath])

  const handleHistoryListLoaded = useCallback(
    (targetKey: string, nextEntries: HistoryEntry[], preferredSha?: string): void => {
      setLoadedKey(targetKey)
      setEntries(nextEntries)
      setSelectedSha(previous => {
        if (preferredSha && nextEntries.some(entry => entry.sha === preferredSha)) {
          return preferredSha
        }
        if (previous && nextEntries.some(entry => entry.sha === previous)) {
          return previous
        }
        return nextEntries[0]?.sha ?? null
      })
      setErrorState(prev => (prev?.key === targetKey ? null : prev))
    },
    []
  )

  const handleHistoryListError = useCallback((targetKey: string, message: string): void => {
    setLoadedKey(targetKey)
    setErrorState({ key: targetKey, message })
  }, [])

  const handleHistoryListSettled = useCallback((): void => {
    setRefreshingKey(null)
  }, [])

  const fetchHistoryList = useCallback(
    async (filePath: string, targetKey: string, options: { preferredSha?: string } = {}): Promise<void> => {
      setRefreshingKey(targetKey)
      await executeHistoryListFetch({
        api,
        filePath,
        targetKey,
        preferredSha: options.preferredSha,
        listAbortRef,
        listSeqRef,
        activeKeyRef,
        isMountedRef,
        onLoaded: handleHistoryListLoaded,
        onError: handleHistoryListError,
        onSettled: handleHistoryListSettled,
      }).promise
    },
    [api, handleHistoryListError, handleHistoryListLoaded, handleHistoryListSettled]
  )

  // Fetch timeline whenever the drawer opens or `{ workspacePath, activeFilePath }` switches.
  useEffect(() => {
    if (!isOpen || !activeFilePath || !activeKey) {
      abortControllerRef(listAbortRef)
      listSeqRef.current += 1
      return
    }
    const { controller } = executeHistoryListFetch({
      api,
      filePath: activeFilePath,
      targetKey: activeKey,
      listAbortRef,
      listSeqRef,
      activeKeyRef,
      isMountedRef,
      onLoaded: handleHistoryListLoaded,
      onError: handleHistoryListError,
      onSettled: handleHistoryListSettled,
    })
    return () => {
      controller.abort()
    }
  }, [
    activeFilePath,
    activeKey,
    api,
    handleHistoryListError,
    handleHistoryListLoaded,
    handleHistoryListSettled,
    isOpen,
  ])

  const visibleEntries = activeKey && loadedKey === activeKey ? entries : []
  const visibleSelectedSha =
    activeKey && loadedKey === activeKey && selectedSha && entries.some(entry => entry.sha === selectedSha)
      ? selectedSha
      : null
  const expectedDiffKey = activeKey && visibleSelectedSha ? `${activeKey}:${visibleSelectedSha}:${against}` : null

  // Fetch diff whenever the selected commit or comparison target (`parent` vs `current`) changes.
  useEffect(() => {
    if (!isOpen || !activeFilePath || !activeKey || !visibleSelectedSha || !expectedDiffKey) {
      abortControllerRef(diffAbortRef)
      diffSeqRef.current += 1
      return
    }

    abortControllerRef(diffAbortRef)
    const controller = new AbortController()
    diffAbortRef.current = controller
    const seq = ++diffSeqRef.current
    const targetKey = activeKey

    void api
      .getHistoryDiff({ path: activeFilePath, sha: visibleSelectedSha, against }, controller.signal)
      .then(response => {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          seq !== diffSeqRef.current ||
          activeKeyRef.current !== targetKey
        ) {
          return
        }
        setDiff(response)
        setLoadedDiffKey(expectedDiffKey)
        setErrorState(prev => (prev?.key === targetKey ? null : prev))
      })
      .catch(diffError => {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          seq !== diffSeqRef.current ||
          activeKeyRef.current !== targetKey
        ) {
          return
        }
        setDiff(null)
        setLoadedDiffKey(expectedDiffKey)
        setErrorState({
          key: targetKey,
          message: diffError instanceof Error ? diffError.message : "Failed to load revision diff",
        })
      })

    return () => {
      controller.abort()
    }
  }, [activeFilePath, activeKey, against, api, expectedDiffKey, isOpen, visibleSelectedSha])

  const refreshHistory = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    const currentKey = activeKeyRef.current
    if (!currentPath || !currentKey) {
      return
    }
    await fetchHistoryList(currentPath, currentKey)
  }, [fetchHistoryList])

  const createCheckpoint = useCallback(
    async (message?: string): Promise<HistoryCheckpointResponse | null> => {
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey) {
        return null
      }

      setIsCreatingCheckpoint(true)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      setStatusMessage(prev => (prev?.key === currentKey ? null : prev))
      try {
        const result = await api.createHistoryCheckpoint({
          path: currentPath,
          ...(message && message.trim().length > 0 ? { message: message.trim() } : {}),
        })

        if (!isMountedRef.current || activeKeyRef.current !== currentKey) {
          return result
        }

        if (result.committed && result.entry) {
          setStatusMessage({ key: currentKey, text: `Saved checkpoint ${result.entry.shortSha}` })
          await fetchHistoryList(currentPath, currentKey, { preferredSha: result.entry.sha })
        } else {
          setStatusMessage({ key: currentKey, text: "No changes since the last checkpoint." })
        }
        return result
      } catch (checkpointError) {
        const messageText = checkpointError instanceof Error ? checkpointError.message : "Failed to save checkpoint"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message: messageText })
        }
        throw new Error(messageText, { cause: checkpointError })
      } finally {
        if (isMountedRef.current) {
          setIsCreatingCheckpoint(false)
        }
      }
    },
    [api, fetchHistoryList]
  )

  const restoreRevision = useCallback(
    async (sha: string): Promise<HistoryRestoreResponse | null> => {
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      const currentWorkspacePath = workspacePathRef.current
      if (!currentPath || !currentKey) {
        return null
      }

      setIsRestoring(true)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      setStatusMessage(prev => (prev?.key === currentKey ? null : prev))
      try {
        const result = await api.restoreHistoryRevision({
          path: currentPath,
          sha,
          ...(currentWorkspacePath ? { workspacePath: currentWorkspacePath } : {}),
        })

        if (!isMountedRef.current || activeKeyRef.current !== currentKey) {
          return result
        }

        onRestoredRef.current?.(result)
        const restoredShort = result.restoredFromSha.slice(0, 7)
        setStatusMessage({
          key: currentKey,
          text: result.entry
            ? `Restored to ${restoredShort} (recorded as ${result.entry.shortSha})`
            : `Restored to ${restoredShort}`,
        })
        await fetchHistoryList(currentPath, currentKey, { preferredSha: result.entry?.sha })
        return result
      } catch (restoreError) {
        const messageText = restoreError instanceof Error ? restoreError.message : "Failed to restore revision"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message: messageText })
        }
        throw new Error(messageText, { cause: restoreError })
      } finally {
        if (isMountedRef.current) {
          setIsRestoring(false)
        }
      }
    },
    [api, fetchHistoryList]
  )

  const handleHistoryUpdated = useCallback(
    (payload: SseHistoryUpdatedPayload): void => {
      if (payload.workspacePath && workspacePathRef.current && payload.workspacePath !== workspacePathRef.current) {
        return
      }
      const currentKey = activeKeyRef.current
      if (isOpenRef.current && activeFilePathRef.current && currentKey && payload.path === activeFilePathRef.current) {
        void fetchHistoryList(payload.path, currentKey)
      }
    },
    [fetchHistoryList]
  )

  const clearError = useCallback(() => {
    setErrorState(null)
  }, [])

  const clearStatusMessage = useCallback(() => {
    setStatusMessage(null)
  }, [])

  const isLoadingList = Boolean(isOpen && activeKey && (loadedKey !== activeKey || refreshingKey === activeKey))
  const isLoadingDiff = Boolean(isOpen && expectedDiffKey && loadedDiffKey !== expectedDiffKey)
  const visibleDiff = expectedDiffKey && loadedDiffKey === expectedDiffKey ? diff : null

  return {
    entries: visibleEntries,
    selectedSha: visibleSelectedSha,
    against,
    diff: visibleDiff,
    isLoadingList,
    isLoadingDiff,
    isCreatingCheckpoint,
    isRestoring,
    error: activeKey && errorState?.key === activeKey ? errorState.message : null,
    statusMessage: activeKey && statusMessage?.key === activeKey ? statusMessage.text : null,
    selectSha: setSelectedSha,
    setAgainst,
    refreshHistory,
    createCheckpoint,
    restoreRevision,
    handleHistoryUpdated,
    clearError,
    clearStatusMessage,
  }
}
