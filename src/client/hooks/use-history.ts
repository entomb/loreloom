import { useCallback, useEffect, useRef, useState } from "react"
import type {
  HistoryCheckpointResponse,
  HistoryDiffAgainst,
  HistoryDiffResponse,
  HistoryRestoreResponse,
  SseHistoryUpdatedPayload,
} from "@shared/api-contracts"
import type { HistoryEntry } from "@shared/domain-types"
import { useLoreloomApi } from "@/lib/api-context"

export interface UseHistoryOptions {
  activeFilePath: string | null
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
export function useHistory({ activeFilePath, isOpen, onRestored }: UseHistoryOptions): HistoryController {
  const api = useLoreloomApi()
  const [loadedPath, setLoadedPath] = useState<string | null>(null)
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const [selectedSha, setSelectedSha] = useState<string | null>(null)
  const [against, setAgainst] = useState<HistoryDiffAgainst>("parent")
  const [loadedDiffKey, setLoadedDiffKey] = useState<string | null>(null)
  const [diff, setDiff] = useState<HistoryDiffResponse | null>(null)
  const [isRefreshingList, setIsRefreshingList] = useState(false)
  const [isCreatingCheckpoint, setIsCreatingCheckpoint] = useState(false)
  const [isRestoring, setIsRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<{ path: string; text: string } | null>(null)

  const activeFilePathRef = useRef<string | null>(activeFilePath)
  const isOpenRef = useRef(isOpen)
  const onRestoredRef = useRef(onRestored)
  const listSeqRef = useRef(0)
  const diffSeqRef = useRef(0)

  useEffect(() => {
    activeFilePathRef.current = activeFilePath
    isOpenRef.current = isOpen
    onRestoredRef.current = onRestored
  }, [activeFilePath, isOpen, onRestored])

  const fetchHistoryList = useCallback(
    async (filePath: string, options: { preferredSha?: string; signal?: AbortSignal } = {}): Promise<void> => {
      const seq = ++listSeqRef.current
      setIsRefreshingList(true)
      try {
        const response = await api.listHistory(filePath, 50, options.signal)
        if (options.signal?.aborted || seq !== listSeqRef.current) {
          return
        }
        setLoadedPath(filePath)
        setEntries(response.entries)
        setSelectedSha(previous => {
          if (options.preferredSha && response.entries.some(entry => entry.sha === options.preferredSha)) {
            return options.preferredSha
          }
          if (previous && response.entries.some(entry => entry.sha === previous)) {
            return previous
          }
          return response.entries[0]?.sha ?? null
        })
        setError(null)
      } catch (loadError) {
        if (options.signal?.aborted || seq !== listSeqRef.current) {
          return
        }
        setLoadedPath(filePath)
        setError(loadError instanceof Error ? loadError.message : "Failed to load article history")
      } finally {
        if (!options.signal?.aborted && seq === listSeqRef.current) {
          setIsRefreshingList(false)
        }
      }
    },
    [api]
  )

  // Fetch timeline whenever the drawer opens or the active file switches; derive empty/loading state during render.
  useEffect(() => {
    if (!isOpen || !activeFilePath) {
      return
    }
    const controller = new AbortController()
    const seq = ++listSeqRef.current

    void api
      .listHistory(activeFilePath, 50, controller.signal)
      .then(response => {
        if (controller.signal.aborted || seq !== listSeqRef.current) {
          return
        }
        setLoadedPath(activeFilePath)
        setEntries(response.entries)
        setSelectedSha(previous => {
          if (previous && response.entries.some(entry => entry.sha === previous)) {
            return previous
          }
          return response.entries[0]?.sha ?? null
        })
        setError(null)
      })
      .catch(loadError => {
        if (controller.signal.aborted || seq !== listSeqRef.current) {
          return
        }
        setLoadedPath(activeFilePath)
        setError(loadError instanceof Error ? loadError.message : "Failed to load article history")
      })

    return () => {
      controller.abort()
    }
  }, [activeFilePath, api, isOpen])

  const visibleEntries = activeFilePath && loadedPath === activeFilePath ? entries : []
  const visibleSelectedSha =
    activeFilePath && loadedPath === activeFilePath && selectedSha && entries.some(entry => entry.sha === selectedSha)
      ? selectedSha
      : null
  const expectedDiffKey =
    activeFilePath && visibleSelectedSha ? `${activeFilePath}:${visibleSelectedSha}:${against}` : null

  // Fetch diff whenever the selected commit or comparison target (`parent` vs `current`) changes.
  useEffect(() => {
    if (!isOpen || !activeFilePath || !visibleSelectedSha || !expectedDiffKey) {
      return
    }

    const controller = new AbortController()
    const seq = ++diffSeqRef.current

    void api
      .getHistoryDiff({ path: activeFilePath, sha: visibleSelectedSha, against }, controller.signal)
      .then(response => {
        if (controller.signal.aborted || seq !== diffSeqRef.current) {
          return
        }
        setDiff(response)
        setLoadedDiffKey(expectedDiffKey)
        setError(null)
      })
      .catch(diffError => {
        if (controller.signal.aborted || seq !== diffSeqRef.current) {
          return
        }
        setDiff(null)
        setLoadedDiffKey(expectedDiffKey)
        setError(diffError instanceof Error ? diffError.message : "Failed to load revision diff")
      })

    return () => {
      controller.abort()
    }
  }, [activeFilePath, against, api, expectedDiffKey, isOpen, visibleSelectedSha])

  const refreshHistory = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    if (!currentPath) {
      return
    }
    await fetchHistoryList(currentPath)
  }, [fetchHistoryList])

  const createCheckpoint = useCallback(
    async (message?: string): Promise<HistoryCheckpointResponse | null> => {
      const currentPath = activeFilePathRef.current
      if (!currentPath) {
        return null
      }

      setIsCreatingCheckpoint(true)
      setError(null)
      setStatusMessage(null)
      try {
        const result = await api.createHistoryCheckpoint({
          path: currentPath,
          ...(message && message.trim().length > 0 ? { message: message.trim() } : {}),
        })

        if (activeFilePathRef.current !== currentPath) {
          return result
        }

        if (result.committed && result.entry) {
          setStatusMessage({ path: currentPath, text: `Saved checkpoint ${result.entry.shortSha}` })
          await fetchHistoryList(currentPath, { preferredSha: result.entry.sha })
        } else {
          setStatusMessage({ path: currentPath, text: "No changes since the last checkpoint." })
        }
        return result
      } catch (checkpointError) {
        const messageText = checkpointError instanceof Error ? checkpointError.message : "Failed to save checkpoint"
        setError(messageText)
        throw new Error(messageText, { cause: checkpointError })
      } finally {
        setIsCreatingCheckpoint(false)
      }
    },
    [api, fetchHistoryList]
  )

  const restoreRevision = useCallback(
    async (sha: string): Promise<HistoryRestoreResponse | null> => {
      const currentPath = activeFilePathRef.current
      if (!currentPath) {
        return null
      }

      setIsRestoring(true)
      setError(null)
      setStatusMessage(null)
      try {
        const result = await api.restoreHistoryRevision({
          path: currentPath,
          sha,
        })

        if (activeFilePathRef.current !== currentPath) {
          return result
        }

        onRestoredRef.current?.(result)
        const restoredShort = result.restoredFromSha.slice(0, 7)
        setStatusMessage({
          path: currentPath,
          text: result.entry
            ? `Restored to ${restoredShort} (recorded as ${result.entry.shortSha})`
            : `Restored to ${restoredShort}`,
        })
        await fetchHistoryList(currentPath, { preferredSha: result.entry?.sha })
        return result
      } catch (restoreError) {
        const messageText = restoreError instanceof Error ? restoreError.message : "Failed to restore revision"
        setError(messageText)
        throw new Error(messageText, { cause: restoreError })
      } finally {
        setIsRestoring(false)
      }
    },
    [api, fetchHistoryList]
  )

  const handleHistoryUpdated = useCallback(
    (payload: SseHistoryUpdatedPayload): void => {
      if (isOpenRef.current && activeFilePathRef.current && payload.path === activeFilePathRef.current) {
        void fetchHistoryList(payload.path)
      }
    },
    [fetchHistoryList]
  )

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  const clearStatusMessage = useCallback(() => {
    setStatusMessage(null)
  }, [])

  const isLoadingList = Boolean(isOpen && activeFilePath && (loadedPath !== activeFilePath || isRefreshingList))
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
    error: activeFilePath ? error : null,
    statusMessage: activeFilePath && statusMessage?.path === activeFilePath ? statusMessage.text : null,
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
