import { useCallback, useEffect, useRef, useState } from "react"
import type { ArticleSidecarResponse, ReorderDraftResponse, SseArticleUpdatedPayload } from "@shared/api-contracts"
import type { BlueprintNode } from "@shared/domain-types"
import { useLoreloomApi } from "@/lib/api-context"

export interface ReconcileArticleClientOptions {
  adoptDraftOrder?: boolean
}

export interface ArticleController {
  article: ArticleSidecarResponse | null
  isLoading: boolean
  isSaving: boolean
  isReordering: boolean
  isReconciling: boolean
  error: string | null
  updateContextPaths: (contextPaths: string[]) => Promise<void>
  updateBlueprint: (nodes: BlueprintNode[], thesis?: string) => Promise<ArticleSidecarResponse | null>
  reorderDraft: (expectedHash?: string) => Promise<ReorderDraftResponse | null>
  reconcileArticle: (options?: ReconcileArticleClientOptions) => Promise<ArticleSidecarResponse | null>
  applyArticle: (updated: ArticleSidecarResponse) => void
  refreshArticle: () => Promise<void>
  handleArticleUpdated: (payload: SseArticleUpdatedPayload) => void
  clearError: () => void
}

/**
 * Loads the active article's lazy sidecar metadata, reconciled blueprint nodes, and resolved context files,
 * and persists context, blueprint, reorder, and reconciliation mutations via LoreloomApiClient.
 */
export function useArticle(activeFilePath: string | null): ArticleController {
  const api = useLoreloomApi()
  const [loadedArticle, setLoadedArticle] = useState<ArticleSidecarResponse | null>(null)
  const [loadedPath, setLoadedPath] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isReordering, setIsReordering] = useState(false)
  const [isReconciling, setIsReconciling] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeFilePathRef = useRef<string | null>(activeFilePath)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    activeFilePathRef.current = activeFilePath
  }, [activeFilePath])

  const fetchArticle = useCallback(
    async (filePath: string, signal?: AbortSignal): Promise<void> => {
      const seq = ++requestSeqRef.current
      try {
        const loaded = await api.getArticle(filePath, signal)
        if (signal?.aborted || seq !== requestSeqRef.current) {
          return
        }
        setLoadedArticle(loaded)
        setLoadedPath(filePath)
        setError(null)
      } catch (loadError) {
        if (signal?.aborted || seq !== requestSeqRef.current) {
          return
        }
        setLoadedPath(filePath)
        setError(loadError instanceof Error ? loadError.message : "Failed to load article metadata")
      }
    },
    [api]
  )

  // Fetch sidecar whenever activeFilePath switches; derive null/loading state without synchronous setState.
  useEffect(() => {
    if (!activeFilePath) {
      requestSeqRef.current += 1
      return
    }
    const controller = new AbortController()
    const seq = ++requestSeqRef.current

    void api
      .getArticle(activeFilePath, controller.signal)
      .then(loaded => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          return
        }
        setLoadedArticle(loaded)
        setLoadedPath(activeFilePath)
        setError(null)
      })
      .catch(loadError => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          return
        }
        setLoadedPath(activeFilePath)
        setError(loadError instanceof Error ? loadError.message : "Failed to load article metadata")
      })

    return () => {
      controller.abort()
    }
  }, [activeFilePath, api])

  const refreshArticle = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    if (!currentPath) {
      return
    }
    await fetchArticle(currentPath)
  }, [fetchArticle])

  const updateContextPaths = useCallback(
    async (contextPaths: string[]): Promise<void> => {
      const currentPath = activeFilePathRef.current
      if (!currentPath) {
        return
      }

      setIsSaving(true)
      setError(null)
      try {
        const updated = await api.updateArticleContext({
          path: currentPath,
          contextPaths,
        })
        if (activeFilePathRef.current === currentPath) {
          setLoadedArticle(updated)
          setLoadedPath(currentPath)
        }
      } catch (saveError) {
        const message = saveError instanceof Error ? saveError.message : "Failed to update attached context"
        setError(message)
        throw new Error(message, { cause: saveError })
      } finally {
        setIsSaving(false)
      }
    },
    [api]
  )

  const updateBlueprint = useCallback(
    async (nodes: BlueprintNode[], thesis?: string): Promise<ArticleSidecarResponse | null> => {
      const currentPath = activeFilePathRef.current
      if (!currentPath) {
        return null
      }

      setIsSaving(true)
      setError(null)
      try {
        const updated = await api.updateArticleBlueprint({
          path: currentPath,
          nodes,
          ...(thesis !== undefined ? { thesis } : {}),
        })
        if (activeFilePathRef.current === currentPath) {
          setLoadedArticle(updated)
          setLoadedPath(currentPath)
        }
        return updated
      } catch (saveError) {
        const message = saveError instanceof Error ? saveError.message : "Failed to save blueprint"
        setError(message)
        throw new Error(message, { cause: saveError })
      } finally {
        setIsSaving(false)
      }
    },
    [api]
  )

  const reorderDraft = useCallback(
    async (expectedHash?: string): Promise<ReorderDraftResponse | null> => {
      const currentPath = activeFilePathRef.current
      if (!currentPath) {
        return null
      }

      setIsReordering(true)
      setError(null)
      try {
        const result = await api.reorderDraft({
          path: currentPath,
          ...(expectedHash !== undefined ? { expectedHash } : {}),
        })
        if (activeFilePathRef.current === currentPath) {
          setLoadedArticle(result.article)
          setLoadedPath(currentPath)
        }
        return result
      } catch (reorderError) {
        const message = reorderError instanceof Error ? reorderError.message : "Failed to sync section order to draft"
        setError(message)
        throw new Error(message, { cause: reorderError })
      } finally {
        setIsReordering(false)
      }
    },
    [api]
  )

  const reconcileArticle = useCallback(
    async (options: ReconcileArticleClientOptions = {}): Promise<ArticleSidecarResponse | null> => {
      const currentPath = activeFilePathRef.current
      if (!currentPath) {
        return null
      }

      setIsReconciling(true)
      setError(null)
      try {
        const updated = await api.reconcileArticle({
          path: currentPath,
          ...(options.adoptDraftOrder !== undefined ? { adoptDraftOrder: options.adoptDraftOrder } : {}),
        })
        if (activeFilePathRef.current === currentPath) {
          setLoadedArticle(updated)
          setLoadedPath(currentPath)
        }
        return updated
      } catch (reconcileError) {
        const message = reconcileError instanceof Error ? reconcileError.message : "Failed to reconcile from draft"
        setError(message)
        throw new Error(message, { cause: reconcileError })
      } finally {
        setIsReconciling(false)
      }
    },
    [api]
  )

  const applyArticle = useCallback((updated: ArticleSidecarResponse): void => {
    if (activeFilePathRef.current && updated.sidecar.filePath === activeFilePathRef.current) {
      setLoadedArticle(updated)
      setLoadedPath(updated.sidecar.filePath)
      setError(null)
    }
  }, [])

  const handleArticleUpdated = useCallback(
    (payload: SseArticleUpdatedPayload): void => {
      if (activeFilePathRef.current && payload.filePath === activeFilePathRef.current) {
        void fetchArticle(payload.filePath)
      }
    },
    [fetchArticle]
  )

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  const article = activeFilePath && loadedArticle?.sidecar.filePath === activeFilePath ? loadedArticle : null
  const isLoading = Boolean(activeFilePath && loadedPath !== activeFilePath)

  return {
    article,
    isLoading,
    isSaving,
    isReordering,
    isReconciling,
    error: activeFilePath ? error : null,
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
