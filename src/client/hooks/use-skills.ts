import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  InstallSkillResponse,
  RemoveSkillResponse,
  SkillContentResponse,
  SseSkillsUpdatedPayload,
} from "@shared/api-contracts"
import type { DiscoveredSkill, RemoteSkillResult } from "@shared/domain-types"
import { useLoreloomApi } from "@/lib/api-context"

export interface UseSkillsOptions {
  workspacePath?: string | null
  enabledSkillIds: readonly string[]
}

export interface SkillsController {
  skills: DiscoveredSkill[]
  managedSkillsDir: string | null
  isLoading: boolean
  error: string | null
  searchQuery: string
  searchResults: RemoteSkillResult[]
  isSearching: boolean
  searchError: string | null
  installingRef: string | null
  removingId: string | null
  refreshSkills: () => Promise<void>
  searchSkills: (query: string) => Promise<void>
  installSkill: (packageRef: string, enable?: boolean) => Promise<InstallSkillResponse | null>
  removeSkill: (skillId: string) => Promise<RemoveSkillResponse | null>
  readSkillContent: (skillId: string) => Promise<SkillContentResponse>
  handleSkillsUpdated: (payload: SseSkillsUpdatedPayload) => void
  clearError: () => void
  clearSearchError: () => void
}

/**
 * Manages discovered local/workspace/installed skills and skills.sh catalog search/install
 * exclusively through `LoreloomApiClient`, staying synchronized via `skills:updated` SSE frames.
 */
export function useSkills(options: UseSkillsOptions): SkillsController {
  const api = useLoreloomApi()
  const workspaceKey = options.workspacePath ?? "__global__"
  const enabledSkillIds = options.enabledSkillIds

  const [rawSkills, setRawSkills] = useState<DiscoveredSkill[]>([])
  const [managedSkillsDir, setManagedSkillsDir] = useState<string | null>(null)
  const [loadedWorkspaceKey, setLoadedWorkspaceKey] = useState<string | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [searchQuery, setSearchQuery] = useState("")
  const [searchResults, setSearchResults] = useState<RemoteSkillResult[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  const [installingRef, setInstallingRef] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)

  const searchAbortRef = useRef<AbortController | null>(null)

  const refreshSkills = useCallback(async (): Promise<void> => {
    setIsRefreshing(true)
    setError(null)
    try {
      const response = await api.listSkills()
      setRawSkills(response.skills)
      setManagedSkillsDir(response.managedSkillsDir)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Failed to load skills")
    } finally {
      setIsRefreshing(false)
    }
  }, [api])

  // Reload discovered skills on mount and whenever the active workspace changes.
  useEffect(() => {
    const controller = new AbortController()
    const targetWorkspaceKey = workspaceKey

    void api
      .listSkills(controller.signal)
      .then(response => {
        if (controller.signal.aborted) {
          return
        }
        setRawSkills(response.skills)
        setManagedSkillsDir(response.managedSkillsDir)
        setError(null)
        setLoadedWorkspaceKey(targetWorkspaceKey)
      })
      .catch(loadError => {
        if (controller.signal.aborted) {
          return
        }
        setError(loadError instanceof Error ? loadError.message : "Failed to load skills")
        setLoadedWorkspaceKey(targetWorkspaceKey)
      })

    return () => {
      controller.abort()
    }
  }, [api, workspaceKey])

  const isLoading = isRefreshing || loadedWorkspaceKey !== workspaceKey

  useEffect(
    () => () => {
      searchAbortRef.current?.abort()
    },
    []
  )

  // Reflect live settings.agent.enabledSkillIds optimistically on every discovered skill.
  const skills = useMemo(() => {
    const enabledSet = new Set(enabledSkillIds)
    return rawSkills.map(skill => ({
      ...skill,
      enabled: enabledSet.has(skill.id),
    }))
  }, [enabledSkillIds, rawSkills])

  const searchSkills = useCallback(
    async (rawQuery: string): Promise<void> => {
      const trimmed = rawQuery.trim()
      setSearchQuery(rawQuery)
      setSearchError(null)

      searchAbortRef.current?.abort()
      if (!trimmed) {
        setSearchResults([])
        setIsSearching(false)
        return
      }

      const controller = new AbortController()
      searchAbortRef.current = controller
      setIsSearching(true)

      try {
        const response = await api.searchRemoteSkills(trimmed, controller.signal)
        if (controller.signal.aborted) {
          return
        }
        setSearchResults(response.results)
      } catch (error_) {
        if (controller.signal.aborted) {
          return
        }
        setSearchError(error_ instanceof Error ? error_.message : "Failed to search skills.sh")
        setSearchResults([])
      } finally {
        if (!controller.signal.aborted) {
          setIsSearching(false)
        }
      }
    },
    [api]
  )

  const installSkill = useCallback(
    async (packageRef: string, enable = true): Promise<InstallSkillResponse | null> => {
      setInstallingRef(packageRef)
      setError(null)
      try {
        const response = await api.installSkill({ packageRef, enable })
        setRawSkills(response.skills)
        return response
      } catch (installError) {
        setError(installError instanceof Error ? installError.message : `Failed to install ${packageRef}`)
        return null
      } finally {
        setInstallingRef(null)
      }
    },
    [api]
  )

  const removeSkill = useCallback(
    async (skillId: string): Promise<RemoveSkillResponse | null> => {
      setRemovingId(skillId)
      setError(null)
      try {
        const response = await api.removeSkill(skillId)
        setRawSkills(response.skills)
        return response
      } catch (removeError) {
        setError(removeError instanceof Error ? removeError.message : "Failed to remove skill")
        return null
      } finally {
        setRemovingId(null)
      }
    },
    [api]
  )

  const readSkillContent = useCallback(
    async (skillId: string): Promise<SkillContentResponse> => api.readSkillContent(skillId),
    [api]
  )

  const handleSkillsUpdated = useCallback((payload: SseSkillsUpdatedPayload): void => {
    setRawSkills(payload.skills)
  }, [])

  const clearError = useCallback((): void => {
    setError(null)
  }, [])

  const clearSearchError = useCallback((): void => {
    setSearchError(null)
  }, [])

  return {
    skills,
    managedSkillsDir,
    isLoading,
    error,
    searchQuery,
    searchResults,
    isSearching,
    searchError,
    installingRef,
    removingId,
    refreshSkills,
    searchSkills,
    installSkill,
    removeSkill,
    readSkillContent,
    handleSkillsUpdated,
    clearError,
    clearSearchError,
  }
}
