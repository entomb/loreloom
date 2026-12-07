import type { MutableRefObject } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
  ArticleSidecarResponse,
  DeleteSectionResponse,
  ReorderDraftResponse,
  SseArticleUpdatedPayload,
} from "@shared/api-contracts"
import type { BlueprintNode } from "@shared/domain-types"
import type { LoreloomTransport } from "@/lib/api"
import { ApiRequestError, FileConflictApiError } from "@/lib/api"
import { useLoreloomApi } from "@/lib/api-context"

export interface ReconcileArticleClientOptions {
  adoptDraftOrder?: boolean
}

export interface UpdateBlueprintOptions {
  /** Explicit target article path for flushing an outgoing article on switch or unmount. */
  filePath?: string
  /** Explicit target workspace path fence for flushing an outgoing article. */
  workspacePath?: string | null
  /** Explicit optimistic-concurrency revision token returned by the latest `ArticleSidecarResponse`. */
  expectedRevision?: string
}

export interface ArticleController {
  article: ArticleSidecarResponse | null
  isLoading: boolean
  isSaving: boolean
  isReordering: boolean
  isReconciling: boolean
  error: string | null
  updateContextPaths: (contextPaths: string[]) => Promise<void>
  updateBlueprint: (
    nodes: BlueprintNode[],
    thesis?: string,
    options?: UpdateBlueprintOptions
  ) => Promise<ArticleSidecarResponse | null>
  reorderDraft: (expectedHash?: string) => Promise<ReorderDraftResponse | null>
  deleteSection: (
    nodeId: string,
    options?: { expectedHash?: string; expectedRevision?: string }
  ) => Promise<DeleteSectionResponse | null>
  reconcileArticle: (options?: ReconcileArticleClientOptions) => Promise<ArticleSidecarResponse | null>
  applyArticle: (updated: ArticleSidecarResponse) => void
  refreshArticle: () => Promise<void>
  handleArticleUpdated: (payload: SseArticleUpdatedPayload) => void
  clearError: () => void
}

function buildArticleKey(workspacePath: string | null, filePath: string | null): string | null {
  if (!filePath) {
    return null
  }
  return `${workspacePath ?? ""}\0${filePath}`
}

function abortControllerRef(ref: MutableRefObject<AbortController | null>): void {
  ref.current?.abort()
}

interface ExecuteArticleFetchParams {
  api: LoreloomTransport
  filePath: string
  targetWorkspacePath: string | null
  fetchAbortRef: MutableRefObject<AbortController | null>
  requestSeqRef: MutableRefObject<number>
  activeKeyRef: MutableRefObject<string | null>
  isMountedRef: MutableRefObject<boolean>
  onLoaded: (key: string, loaded: ArticleSidecarResponse) => void
  onError: (key: string, message: string) => void
}

function executeArticleFetch({
  api,
  filePath,
  targetWorkspacePath,
  fetchAbortRef,
  requestSeqRef,
  activeKeyRef,
  isMountedRef,
  onLoaded,
  onError,
}: ExecuteArticleFetchParams): { controller: AbortController | null; promise: Promise<void> } {
  const requestKey = buildArticleKey(targetWorkspacePath, filePath)
  if (!requestKey) {
    return { controller: null, promise: Promise.resolve() }
  }
  fetchAbortRef.current?.abort()
  const controller = new AbortController()
  fetchAbortRef.current = controller
  const seq = ++requestSeqRef.current
  const promise = (async () => {
    try {
      const loaded = await api.getArticle(filePath, controller.signal)
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== requestSeqRef.current ||
        activeKeyRef.current !== requestKey
      ) {
        return
      }
      onLoaded(requestKey, loaded)
    } catch (loadError) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== requestSeqRef.current ||
        activeKeyRef.current !== requestKey
      ) {
        return
      }
      onError(requestKey, loadError instanceof Error ? loadError.message : "Failed to load article metadata")
    }
  })()
  return { controller, promise }
}

/**
 * Loads the active article's lazy sidecar metadata, reconciled blueprint nodes, and resolved context files,
 * keyed on `{ workspacePath, activeFilePath }` so cross-workspace same-path files never share stale state.
 */
export function useArticle(activeFilePath: string | null, workspacePath: string | null = null): ArticleController {
  const api = useLoreloomApi()
  const activeKey = buildArticleKey(workspacePath, activeFilePath)

  const [loadedArticle, setLoadedArticle] = useState<ArticleSidecarResponse | null>(null)
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [activeSaveCount, setActiveSaveCount] = useState(0)
  const [isReordering, setIsReordering] = useState(false)
  const [isReconciling, setIsReconciling] = useState(false)
  const [errorState, setErrorState] = useState<{ key: string | null; message: string } | null>(null)

  const activeFilePathRef = useRef<string | null>(activeFilePath)
  const workspacePathRef = useRef<string | null>(workspacePath)
  const activeKeyRef = useRef<string | null>(activeKey)
  const loadedArticleRef = useRef<ArticleSidecarResponse | null>(loadedArticle)
  const loadedKeyRef = useRef<string | null>(loadedKey)
  const requestSeqRef = useRef(0)
  const mutationSeqRef = useRef(0)
  const lastCommittedMutationSeqRef = useRef(0)
  const fetchAbortRef = useRef<AbortController | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      requestSeqRef.current += 1
      abortControllerRef(fetchAbortRef)
    }
  }, [])

  useEffect(() => {
    activeFilePathRef.current = activeFilePath
    workspacePathRef.current = workspacePath
    activeKeyRef.current = activeKey
  }, [activeFilePath, activeKey, workspacePath])

  useEffect(() => {
    loadedArticleRef.current = loadedArticle
    loadedKeyRef.current = loadedKey
  }, [loadedArticle, loadedKey])

  const commitLoadedArticle = useCallback((key: string, nextArticle: ArticleSidecarResponse) => {
    loadedArticleRef.current = nextArticle
    loadedKeyRef.current = key
    setLoadedArticle(nextArticle)
    setLoadedKey(key)
    setErrorState(prev => (prev?.key === key ? null : prev))
  }, [])

  const invalidateInFlightReads = useCallback((): void => {
    requestSeqRef.current += 1
    fetchAbortRef.current?.abort()
  }, [])

  const handleArticleLoadError = useCallback((requestKey: string, message: string): void => {
    loadedKeyRef.current = requestKey
    setLoadedKey(requestKey)
    setErrorState({ key: requestKey, message })
  }, [])

  const fetchArticle = useCallback(
    async (filePath: string, targetWorkspacePath: string | null): Promise<void> => {
      await executeArticleFetch({
        api,
        filePath,
        targetWorkspacePath,
        fetchAbortRef,
        requestSeqRef,
        activeKeyRef,
        isMountedRef,
        onLoaded: commitLoadedArticle,
        onError: handleArticleLoadError,
      }).promise
    },
    [api, commitLoadedArticle, handleArticleLoadError]
  )

  // Fetch sidecar whenever `{ workspacePath, activeFilePath }` changes; derive null/loading state without sync setState.
  useEffect(() => {
    lastCommittedMutationSeqRef.current = mutationSeqRef.current
    if (!activeFilePath || !activeKey) {
      abortControllerRef(fetchAbortRef)
      requestSeqRef.current += 1
      return
    }
    const { controller } = executeArticleFetch({
      api,
      filePath: activeFilePath,
      targetWorkspacePath: workspacePath,
      fetchAbortRef,
      requestSeqRef,
      activeKeyRef,
      isMountedRef,
      onLoaded: commitLoadedArticle,
      onError: handleArticleLoadError,
    })
    return () => {
      controller?.abort()
    }
  }, [activeFilePath, activeKey, api, commitLoadedArticle, handleArticleLoadError, workspacePath])

  const refreshArticle = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    if (!currentPath) {
      return
    }
    await fetchArticle(currentPath, workspacePathRef.current)
  }, [fetchArticle])

  const updateContextPaths = useCallback(
    async (contextPaths: string[]): Promise<void> => {
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey) {
        return
      }

      const mutationSeq = ++mutationSeqRef.current
      invalidateInFlightReads()
      setActiveSaveCount(count => count + 1)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      try {
        const updated = await api.updateArticleContext({
          path: currentPath,
          contextPaths,
        })
        if (
          isMountedRef.current &&
          activeKeyRef.current === currentKey &&
          mutationSeq >= lastCommittedMutationSeqRef.current
        ) {
          lastCommittedMutationSeqRef.current = mutationSeq
          invalidateInFlightReads()
          commitLoadedArticle(currentKey, updated)
        }
      } catch (saveError) {
        const message = saveError instanceof Error ? saveError.message : "Failed to update attached context"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message })
        }
        if (saveError instanceof ApiRequestError || saveError instanceof FileConflictApiError) {
          throw saveError
        }
        throw new Error(message, { cause: saveError })
      } finally {
        if (isMountedRef.current) {
          setActiveSaveCount(count => Math.max(0, count - 1))
        }
      }
    },
    [api, commitLoadedArticle, invalidateInFlightReads]
  )

  const updateBlueprint = useCallback(
    async (
      nodes: BlueprintNode[],
      thesis?: string,
      options: UpdateBlueprintOptions = {}
    ): Promise<ArticleSidecarResponse | null> => {
      const targetPath = options.filePath ?? activeFilePathRef.current
      const targetWorkspacePath = options.workspacePath !== undefined ? options.workspacePath : workspacePathRef.current
      const targetKey = buildArticleKey(targetWorkspacePath, targetPath)
      if (!targetPath || !targetKey) {
        return null
      }

      const expectedRevision =
        options.expectedRevision !== undefined
          ? options.expectedRevision
          : loadedKeyRef.current === targetKey
            ? loadedArticleRef.current?.revision
            : undefined

      const isActiveTarget = activeKeyRef.current === targetKey
      const mutationSeq = isActiveTarget ? ++mutationSeqRef.current : 0
      if (isActiveTarget) {
        invalidateInFlightReads()
        setActiveSaveCount(count => count + 1)
        setErrorState(prev => (prev?.key === targetKey ? null : prev))
      }
      try {
        const updated = await api.updateArticleBlueprint({
          path: targetPath,
          nodes,
          ...(thesis !== undefined ? { thesis } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(targetWorkspacePath ? { workspacePath: targetWorkspacePath } : {}),
        })
        if (
          isMountedRef.current &&
          activeKeyRef.current === targetKey &&
          (!isActiveTarget || mutationSeq >= lastCommittedMutationSeqRef.current)
        ) {
          if (isActiveTarget) {
            lastCommittedMutationSeqRef.current = mutationSeq
          }
          invalidateInFlightReads()
          commitLoadedArticle(targetKey, updated)
        }
        return updated
      } catch (saveError) {
        const message = saveError instanceof Error ? saveError.message : "Failed to save blueprint"
        if (isMountedRef.current && activeKeyRef.current === targetKey) {
          setErrorState({ key: targetKey, message })
        }
        if (saveError instanceof ApiRequestError || saveError instanceof FileConflictApiError) {
          throw saveError
        }
        throw new Error(message, { cause: saveError })
      } finally {
        if (isActiveTarget && isMountedRef.current) {
          setActiveSaveCount(count => Math.max(0, count - 1))
        }
      }
    },
    [api, commitLoadedArticle, invalidateInFlightReads]
  )

  const reorderDraft = useCallback(
    async (expectedHash?: string): Promise<ReorderDraftResponse | null> => {
      const currentPath = activeFilePathRef.current
      const currentWorkspacePath = workspacePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey) {
        return null
      }

      const mutationSeq = ++mutationSeqRef.current
      invalidateInFlightReads()
      setIsReordering(true)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      try {
        const result = await api.reorderDraft({
          path: currentPath,
          ...(expectedHash !== undefined ? { expectedHash } : {}),
          ...(currentWorkspacePath ? { workspacePath: currentWorkspacePath } : {}),
        })
        if (
          isMountedRef.current &&
          activeKeyRef.current === currentKey &&
          mutationSeq >= lastCommittedMutationSeqRef.current
        ) {
          lastCommittedMutationSeqRef.current = mutationSeq
          invalidateInFlightReads()
          commitLoadedArticle(currentKey, result.article)
        }
        return result
      } catch (reorderError) {
        const message = reorderError instanceof Error ? reorderError.message : "Failed to sync section order to draft"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message })
        }
        if (reorderError instanceof ApiRequestError || reorderError instanceof FileConflictApiError) {
          throw reorderError
        }
        throw new Error(message, { cause: reorderError })
      } finally {
        if (isMountedRef.current) {
          setIsReordering(false)
        }
      }
    },
    [api, commitLoadedArticle, invalidateInFlightReads]
  )

  const deleteSection = useCallback(
    async (
      nodeId: string,
      options: { expectedHash?: string; expectedRevision?: string } = {}
    ): Promise<DeleteSectionResponse | null> => {
      const currentPath = activeFilePathRef.current
      const currentWorkspacePath = workspacePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey) {
        return null
      }

      const expectedRevision =
        options.expectedRevision !== undefined
          ? options.expectedRevision
          : loadedKeyRef.current === currentKey
            ? loadedArticleRef.current?.revision
            : undefined

      const mutationSeq = ++mutationSeqRef.current
      invalidateInFlightReads()
      setActiveSaveCount(count => count + 1)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      try {
        const result = await api.deleteSection({
          path: currentPath,
          nodeId,
          ...(options.expectedHash !== undefined ? { expectedHash: options.expectedHash } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(currentWorkspacePath ? { workspacePath: currentWorkspacePath } : {}),
        })
        if (
          isMountedRef.current &&
          activeKeyRef.current === currentKey &&
          mutationSeq >= lastCommittedMutationSeqRef.current
        ) {
          lastCommittedMutationSeqRef.current = mutationSeq
          invalidateInFlightReads()
          commitLoadedArticle(currentKey, result.article)
        }
        return result
      } catch (deleteError) {
        const message = deleteError instanceof Error ? deleteError.message : "Failed to delete section"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message })
        }
        if (deleteError instanceof ApiRequestError || deleteError instanceof FileConflictApiError) {
          throw deleteError
        }
        throw new Error(message, { cause: deleteError })
      } finally {
        if (isMountedRef.current) {
          setActiveSaveCount(count => Math.max(0, count - 1))
        }
      }
    },
    [api, commitLoadedArticle, invalidateInFlightReads]
  )

  const reconcileArticle = useCallback(
    async (options: ReconcileArticleClientOptions = {}): Promise<ArticleSidecarResponse | null> => {
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey) {
        return null
      }

      const mutationSeq = ++mutationSeqRef.current
      invalidateInFlightReads()
      setIsReconciling(true)
      setErrorState(prev => (prev?.key === currentKey ? null : prev))
      try {
        const updated = await api.reconcileArticle({
          path: currentPath,
          ...(options.adoptDraftOrder !== undefined ? { adoptDraftOrder: options.adoptDraftOrder } : {}),
        })
        if (
          isMountedRef.current &&
          activeKeyRef.current === currentKey &&
          mutationSeq >= lastCommittedMutationSeqRef.current
        ) {
          lastCommittedMutationSeqRef.current = mutationSeq
          invalidateInFlightReads()
          commitLoadedArticle(currentKey, updated)
        }
        return updated
      } catch (reconcileError) {
        const message = reconcileError instanceof Error ? reconcileError.message : "Failed to reconcile from draft"
        if (isMountedRef.current && activeKeyRef.current === currentKey) {
          setErrorState({ key: currentKey, message })
        }
        if (reconcileError instanceof ApiRequestError || reconcileError instanceof FileConflictApiError) {
          throw reconcileError
        }
        throw new Error(message, { cause: reconcileError })
      } finally {
        if (isMountedRef.current) {
          setIsReconciling(false)
        }
      }
    },
    [api, commitLoadedArticle, invalidateInFlightReads]
  )

  const applyArticle = useCallback(
    (updated: ArticleSidecarResponse): void => {
      const currentKey = activeKeyRef.current
      if (currentKey && activeFilePathRef.current && updated.sidecar.filePath === activeFilePathRef.current) {
        invalidateInFlightReads()
        commitLoadedArticle(currentKey, updated)
      }
    },
    [commitLoadedArticle, invalidateInFlightReads]
  )

  const handleArticleUpdated = useCallback(
    (payload: SseArticleUpdatedPayload): void => {
      if (payload.workspacePath && workspacePathRef.current && payload.workspacePath !== workspacePathRef.current) {
        return
      }
      if (activeFilePathRef.current && payload.filePath === activeFilePathRef.current) {
        void fetchArticle(payload.filePath, workspacePathRef.current)
      }
    },
    [fetchArticle]
  )

  const clearError = useCallback(() => {
    setErrorState(null)
  }, [])

  const article =
    activeKey && loadedKey === activeKey && loadedArticle?.sidecar.filePath === activeFilePath ? loadedArticle : null
  const isLoading = Boolean(activeKey && loadedKey !== activeKey)
  const isSaving = activeSaveCount > 0

  return {
    article,
    isLoading,
    isSaving,
    isReordering,
    isReconciling,
    error: activeKey && errorState?.key === activeKey ? errorState.message : null,
    updateContextPaths,
    updateBlueprint,
    reorderDraft,
    deleteSection,
    reconcileArticle,
    applyArticle,
    refreshArticle,
    handleArticleUpdated,
    clearError,
  }
}
