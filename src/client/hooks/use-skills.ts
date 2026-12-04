import type { MutableRefObject } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  InstallSkillResponse,
  RemoveSkillResponse,
  SkillContentResponse,
  SkillsListResponse,
  SseSkillsUpdatedPayload,
} from "@shared/api-contracts"
import type { DiscoveredSkill, RemoteSkillResult } from "@shared/domain-types"
import type { LoreloomTransport } from "@/lib/api"
import { useLoreloomApi } from "@/lib/api-context"

function abortControllerRef(ref: MutableRefObject<AbortController | null>): void {
  ref.current?.abort()
}

interface ExecuteSkillsFetchParams {
  api: LoreloomTransport
  targetWorkspaceKey: string
  listAbortRef: MutableRefObject<AbortController | null>
  skillsRequestSeqRef: MutableRefObject<number>
  workspaceKeyRef: MutableRefObject<string>
  isMountedRef: MutableRefObject<boolean>
  onLoaded: (workspaceKey: string, response: SkillsListResponse) => void
  onError: (workspaceKey: string, message: string) => void
  onSettled: () => void
}

function executeSkillsFetch({
  api,
  targetWorkspaceKey,
  listAbortRef,
  skillsRequestSeqRef,
  workspaceKeyRef,
  isMountedRef,
  onLoaded,
  onError,
  onSettled,
}: ExecuteSkillsFetchParams): { controller: AbortController; promise: Promise<void> } {
  listAbortRef.current?.abort()
  const controller = new AbortController()
  listAbortRef.current = controller
  const seq = ++skillsRequestSeqRef.current
  const promise = (async () => {
    try {
      const response = await api.listSkills(controller.signal)
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== skillsRequestSeqRef.current ||
        workspaceKeyRef.current !== targetWorkspaceKey
      ) {
        return
      }
      onLoaded(targetWorkspaceKey, response)
    } catch (loadError) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        seq !== skillsRequestSeqRef.current ||
        workspaceKeyRef.current !== targetWorkspaceKey
      ) {
        return
      }
      onError(targetWorkspaceKey, loadError instanceof Error ? loadError.message : "Failed to load skills")
    } finally {
      if (isMountedRef.current && seq === skillsRequestSeqRef.current) {
        onSettled()
      }
    }
  })()
  return { controller, promise }
}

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

  const workspaceKeyRef = useRef(workspaceKey)
  const skillsRequestSeqRef = useRef(0)
  const listAbortRef = useRef<AbortController | null>(null)
  const searchAbortRef = useRef<AbortController | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    workspaceKeyRef.current = workspaceKey
  }, [workspaceKey])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      skillsRequestSeqRef.current += 1
      abortControllerRef(listAbortRef)
      abortControllerRef(searchAbortRef)
    }
  }, [])

  const handleSkillsLoaded = useCallback((targetWorkspaceKey: string, response: SkillsListResponse): void => {
    setRawSkills(response.skills)
    setManagedSkillsDir(response.managedSkillsDir)
    setError(null)
    setLoadedWorkspaceKey(targetWorkspaceKey)
  }, [])

  const handleSkillsError = useCallback((targetWorkspaceKey: string, message: string): void => {
    setError(message)
    setLoadedWorkspaceKey(targetWorkspaceKey)
  }, [])

  const handleSkillsSettled = useCallback((): void => {
    setIsRefreshing(false)
  }, [])

  const refreshSkills = useCallback(async (): Promise<void> => {
    setIsRefreshing(true)
    setError(null)
    await executeSkillsFetch({
      api,
      targetWorkspaceKey: workspaceKeyRef.current,
      listAbortRef,
      skillsRequestSeqRef,
      workspaceKeyRef,
      isMountedRef,
      onLoaded: handleSkillsLoaded,
      onError: handleSkillsError,
      onSettled: handleSkillsSettled,
    }).promise
  }, [api, handleSkillsError, handleSkillsLoaded, handleSkillsSettled])

  // Reload discovered skills on mount and whenever the active workspace changes.
  useEffect(() => {
    const { controller } = executeSkillsFetch({
      api,
      targetWorkspaceKey: workspaceKey,
      listAbortRef,
      skillsRequestSeqRef,
      workspaceKeyRef,
      isMountedRef,
      onLoaded: handleSkillsLoaded,
      onError: handleSkillsError,
      onSettled: handleSkillsSettled,
    })
    return () => {
      controller.abort()
    }
  }, [api, handleSkillsError, handleSkillsLoaded, handleSkillsSettled, workspaceKey])

  const isLoading = isRefreshing || loadedWorkspaceKey !== workspaceKey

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
        if (!isMountedRef.current || controller.signal.aborted) {
          return
        }
        setSearchResults(response.results)
      } catch (error_) {
        if (!isMountedRef.current || controller.signal.aborted) {
          return
        }
        setSearchError(error_ instanceof Error ? error_.message : "Failed to search skills.sh")
        setSearchResults([])
      } finally {
        if (isMountedRef.current && !controller.signal.aborted) {
          setIsSearching(false)
        }
      }
    },
    [api]
  )

  const installSkill = useCallback(
    async (packageRef: string, enable = true): Promise<InstallSkillResponse | null> => {
      const targetWorkspaceKey = workspaceKeyRef.current
      listAbortRef.current?.abort()
      const seq = ++skillsRequestSeqRef.current
      setIsRefreshing(false)
      setInstallingRef(packageRef)
      setError(null)
      try {
        const response = await api.installSkill({ packageRef, enable })
        if (!isMountedRef.current) {
          return response
        }
        if (workspaceKeyRef.current === targetWorkspaceKey && seq === skillsRequestSeqRef.current) {
          setRawSkills(response.skills)
          setLoadedWorkspaceKey(targetWorkspaceKey)
        }
        return response
      } catch (installError) {
        if (isMountedRef.current && workspaceKeyRef.current === targetWorkspaceKey) {
          setError(installError instanceof Error ? installError.message : `Failed to install ${packageRef}`)
        }
        return null
      } finally {
        if (isMountedRef.current) {
          setInstallingRef(current => (current === packageRef ? null : current))
        }
      }
    },
    [api]
  )

  const removeSkill = useCallback(
    async (skillId: string): Promise<RemoveSkillResponse | null> => {
      const targetWorkspaceKey = workspaceKeyRef.current
      listAbortRef.current?.abort()
      const seq = ++skillsRequestSeqRef.current
      setIsRefreshing(false)
      setRemovingId(skillId)
      setError(null)
      try {
        const response = await api.removeSkill(skillId)
        if (!isMountedRef.current) {
          return response
        }
        if (workspaceKeyRef.current === targetWorkspaceKey && seq === skillsRequestSeqRef.current) {
          setRawSkills(response.skills)
          setLoadedWorkspaceKey(targetWorkspaceKey)
        }
        return response
      } catch (removeError) {
        if (isMountedRef.current && workspaceKeyRef.current === targetWorkspaceKey) {
          setError(removeError instanceof Error ? removeError.message : "Failed to remove skill")
        }
        return null
      } finally {
        if (isMountedRef.current) {
          setRemovingId(current => (current === skillId ? null : current))
        }
      }
    },
    [api]
  )

  const readSkillContent = useCallback(
    async (skillId: string): Promise<SkillContentResponse> => api.readSkillContent(skillId),
    [api]
  )

  const handleSkillsUpdated = useCallback((payload: SseSkillsUpdatedPayload): void => {
    if (!isMountedRef.current) {
      return
    }
    listAbortRef.current?.abort()
    skillsRequestSeqRef.current += 1
    setIsRefreshing(false)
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
