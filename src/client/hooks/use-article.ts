import { useCallback, useEffect, useRef, useState } from "react"
import type { ArticleSidecarResponse, SseArticleUpdatedPayload } from "@shared/api-contracts"
import { loreloomApi } from "@/lib/api"

export interface ArticleController {
  article: ArticleSidecarResponse | null
  isLoading: boolean
  isSaving: boolean
  error: string | null
  updateContextPaths: (contextPaths: string[]) => Promise<void>
  refreshArticle: () => Promise<void>
  handleArticleUpdated: (payload: SseArticleUpdatedPayload) => void
  clearError: () => void
}

/**
 * Loads the active article's lazy sidecar metadata and resolved context files,
 * and persists context attachment mutations via LoreloomApiClient.
 */
export function useArticle(activeFilePath: string | null): ArticleController {
  const [loadedArticle, setLoadedArticle] = useState<ArticleSidecarResponse | null>(null)
  const [loadedPath, setLoadedPath] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeFilePathRef = useRef<string | null>(activeFilePath)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    activeFilePathRef.current = activeFilePath
  }, [activeFilePath])

  const fetchArticle = useCallback(async (filePath: string, signal?: AbortSignal): Promise<void> => {
    const seq = ++requestSeqRef.current
    try {
      const loaded = await loreloomApi.getArticle(filePath, signal)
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
  }, [])

  // Fetch sidecar whenever activeFilePath switches; derive null/loading state without synchronous setState.
  useEffect(() => {
    if (!activeFilePath) {
      requestSeqRef.current += 1
      return
    }
    const controller = new AbortController()
    const seq = ++requestSeqRef.current

    void loreloomApi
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
  }, [activeFilePath])

  const refreshArticle = useCallback(async (): Promise<void> => {
    const currentPath = activeFilePathRef.current
    if (!currentPath) {
      return
    }
    await fetchArticle(currentPath)
  }, [fetchArticle])

  const updateContextPaths = useCallback(async (contextPaths: string[]): Promise<void> => {
    const currentPath = activeFilePathRef.current
    if (!currentPath) {
      return
    }

    setIsSaving(true)
    setError(null)
    try {
      const updated = await loreloomApi.updateArticleContext({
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
    error: activeFilePath ? error : null,
    updateContextPaths,
    refreshArticle,
    handleArticleUpdated,
    clearError,
  }
}
