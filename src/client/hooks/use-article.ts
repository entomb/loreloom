import { useCallback, useEffect, useRef, useState } from "react"
import type { ArticleSidecarResponse, ReorderDraftResponse, SseArticleUpdatedPayload } from "@shared/api-contracts"
import type { BlueprintNode } from "@shared/domain-types"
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

/**
 * Loads the active article's lazy sidecar metadata, reconciled blueprint nodes, and resolved context files,
 * keyed on `{ workspacePath, activeFilePath }` so cross-workspace same-path files never share stale state.
 */
export function useArticle(activeFilePath: string | null, workspacePath: string | null = null): ArticleController {
  const api = useLoreloomApi()
  const activeKey = buildArticleKey(workspacePath, activeFilePath)

  const [loadedArticle, setLoadedArticle] = useState<ArticleSidecarResponse | null>(null)
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isReordering, setIsReordering] = useState(false)
  const [isReconciling, setIsReconciling] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeFilePathRef = useRef<string | null>(activeFilePath)
  const workspacePathRef = useRef<string | null>(workspacePath)
  const activeKeyRef = useRef<string | null>(activeKey)
  const loadedArticleRef = useRef<ArticleSidecarResponse | null>(loadedArticle)
  const loadedKeyRef = useRef<string | null>(loadedKey)
  const requestSeqRef = useRef(0)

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
    setError(null)
  }, [])

  const fetchArticle = useCallback(
    async (filePath: string, targetWorkspacePath: string | null, signal?: AbortSignal): Promise<void> => {
      const requestKey = buildArticleKey(targetWorkspacePath, filePath)
      if (!requestKey) {
        return
      }
      const seq = ++requestSeqRef.current
      try {
        const loaded = await api.getArticle(filePath, signal)
        if (signal?.aborted || seq !== requestSeqRef.current || activeKeyRef.current !== requestKey) {
          return
        }
        commitLoadedArticle(requestKey, loaded)
      } catch (loadError) {
        if (signal?.aborted || seq !== requestSeqRef.current || activeKeyRef.current !== requestKey) {
          return
        }
        loadedKeyRef.current = requestKey
        setLoadedKey(requestKey)
        setError(loadError instanceof Error ? loadError.message : "Failed to load article metadata")
      }
    },
    [api, commitLoadedArticle]
  )

  // Fetch sidecar whenever `{ workspacePath, activeFilePath }` changes; derive null/loading state without sync setState.
  useEffect(() => {
    if (!activeFilePath || !activeKey) {
      requestSeqRef.current += 1
      return
    }
    const controller = new AbortController()
    const seq = ++requestSeqRef.current
    const requestKey = activeKey

    void api
      .getArticle(activeFilePath, controller.signal)
      .then(loaded => {
        if (controller.signal.aborted || seq !== requestSeqRef.current || activeKeyRef.current !== requestKey) {
          return
        }
        commitLoadedArticle(requestKey, loaded)
      })
      .catch(loadError => {
        if (controller.signal.aborted || seq !== requestSeqRef.current || activeKeyRef.current !== requestKey) {
          return
        }
        loadedKeyRef.current = requestKey
        setLoadedKey(requestKey)
        setError(loadError instanceof Error ? loadError.message : "Failed to load article metadata")
      })

    return () => {
      controller.abort()
    }
  }, [activeFilePath, activeKey, api, commitLoadedArticle])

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

      setIsSaving(true)
      setError(null)
      try {
        const updated = await api.updateArticleContext({
          path: currentPath,
          contextPaths,
        })
        if (activeKeyRef.current === currentKey) {
          commitLoadedArticle(currentKey, updated)
        }
      } catch (saveError) {
        const message = saveError instanceof Error ? saveError.message : "Failed to update attached context"
        if (activeKeyRef.current === currentKey) {
          setError(message)
        }
        if (saveError instanceof ApiRequestError || saveError instanceof FileConflictApiError) {
          throw saveError
        }
        throw new Error(message, { cause: saveError })
      } finally {
        setIsSaving(false)
      }
    },
    [api, commitLoadedArticle]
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
      if (isActiveTarget) {
        setIsSaving(true)
        setError(null)
      }
      try {
        const updated = await api.updateArticleBlueprint({
          path: targetPath,
          nodes,
          ...(thesis !== undefined ? { thesis } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(targetWorkspacePath ? { workspacePath: targetWorkspacePath } : {}),
        })
        if (activeKeyRef.current === targetKey) {
          commitLoadedArticle(targetKey, updated)
        }
        return updated
      } catch (saveError) {
        const message = saveError instanceof Error ? saveError.message : "Failed to save blueprint"
        if (activeKeyRef.current === targetKey) {
          setError(message)
        }
        if (saveError instanceof ApiRequestError || saveError instanceof FileConflictApiError) {
          throw saveError
        }
        throw new Error(message, { cause: saveError })
      } finally {
        if (isActiveTarget) {
          setIsSaving(false)
        }
      }
    },
    [api, commitLoadedArticle]
  )

  const reorderDraft = useCallback(
    async (expectedHash?: string): Promise<ReorderDraftResponse | null> => {
      const currentPath = activeFilePathRef.current
      const currentWorkspacePath = workspacePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey) {
        return null
      }

      setIsReordering(true)
      setError(null)
      try {
        const result = await api.reorderDraft({
          path: currentPath,
          ...(expectedHash !== undefined ? { expectedHash } : {}),
          ...(currentWorkspacePath ? { workspacePath: currentWorkspacePath } : {}),
        })
        if (activeKeyRef.current === currentKey) {
          commitLoadedArticle(currentKey, result.article)
        }
        return result
      } catch (reorderError) {
        const message = reorderError instanceof Error ? reorderError.message : "Failed to sync section order to draft"
        if (activeKeyRef.current === currentKey) {
          setError(message)
        }
        if (reorderError instanceof ApiRequestError || reorderError instanceof FileConflictApiError) {
          throw reorderError
        }
        throw new Error(message, { cause: reorderError })
      } finally {
        setIsReordering(false)
      }
    },
    [api, commitLoadedArticle]
  )

  const reconcileArticle = useCallback(
    async (options: ReconcileArticleClientOptions = {}): Promise<ArticleSidecarResponse | null> => {
      const currentPath = activeFilePathRef.current
      const currentKey = activeKeyRef.current
      if (!currentPath || !currentKey) {
        return null
      }

      setIsReconciling(true)
      setError(null)
      try {
        const updated = await api.reconcileArticle({
          path: currentPath,
          ...(options.adoptDraftOrder !== undefined ? { adoptDraftOrder: options.adoptDraftOrder } : {}),
        })
        if (activeKeyRef.current === currentKey) {
          commitLoadedArticle(currentKey, updated)
        }
        return updated
      } catch (reconcileError) {
        const message = reconcileError instanceof Error ? reconcileError.message : "Failed to reconcile from draft"
        if (activeKeyRef.current === currentKey) {
          setError(message)
        }
        if (reconcileError instanceof ApiRequestError || reconcileError instanceof FileConflictApiError) {
          throw reconcileError
        }
        throw new Error(message, { cause: reconcileError })
      } finally {
        setIsReconciling(false)
      }
    },
    [api, commitLoadedArticle]
  )

  const applyArticle = useCallback(
    (updated: ArticleSidecarResponse): void => {
      const currentKey = activeKeyRef.current
      if (currentKey && activeFilePathRef.current && updated.sidecar.filePath === activeFilePathRef.current) {
        commitLoadedArticle(currentKey, updated)
      }
    },
    [commitLoadedArticle]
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
    setError(null)
  }, [])

  const article =
    activeKey && loadedKey === activeKey && loadedArticle?.sidecar.filePath === activeFilePath ? loadedArticle : null
  const isLoading = Boolean(activeKey && loadedKey !== activeKey)

  return {
    article,
    isLoading,
    isSaving,
    isReordering,
    isReconciling,
    error: activeKey ? error : null,
    updateContextPaths,
    updateBlueprint,
    reorderDraft,
    reconcileArticle,
    applyArticle,
    refreshArticle,
    handleArticleUpdated,
    clearError,
  }
}
