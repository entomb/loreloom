import { useCallback, useEffect, useState } from "react"
import type { BackendState, BackendTarget } from "@shared/desktop-types"
import { getDesktopBridge, isSameBackendTarget } from "@/lib/desktop-bridge"

export interface DesktopBackendController {
  isElectron: boolean
  backendState: BackendState | null
  wslDistros: string[]
  wslError: string | null
  isLoadingDistros: boolean
  isSwitching: boolean
  switchError: string | null
  refreshDistros: () => Promise<void>
  switchBackend: (target: BackendTarget) => Promise<void>
  pickFolder: () => Promise<string | null>
  clearSwitchError: () => void
}

/**
 * Manages Electron desktop IPC state (active Local/WSL backend, WSL distro enumeration,
 * backend switching, and native OS folder picking). Stays a zero-cost no-op in browser mode.
 */
export function useDesktopBackend(): DesktopBackendController {
  const bridge = getDesktopBridge()
  const isElectron = bridge !== null

  const [backendState, setBackendState] = useState<BackendState | null>(null)
  const [wslDistros, setWslDistros] = useState<string[]>([])
  const [wslError, setWslError] = useState<string | null>(null)
  const [isLoadingDistros, setIsLoadingDistros] = useState(false)
  const [isSwitching, setIsSwitching] = useState(false)
  const [switchError, setSwitchError] = useState<string | null>(null)

  const refreshDistros = useCallback(async (): Promise<void> => {
    const activeBridge = getDesktopBridge()
    if (!activeBridge) {
      return
    }
    setIsLoadingDistros(true)
    try {
      const result = await activeBridge.listWslDistros()
      setWslDistros(result.distros)
      setWslError(result.error)
    } catch (error) {
      setWslError(error instanceof Error ? error.message : "Unable to list WSL distributions")
    } finally {
      setIsLoadingDistros(false)
    }
  }, [])

  useEffect(() => {
    const activeBridge = getDesktopBridge()
    if (!activeBridge) {
      return
    }

    let cancelled = false

    void activeBridge
      .getBackendState()
      .then(state => {
        if (!cancelled) {
          setBackendState(state)
          if (state.wslSupported) {
            void refreshDistros()
          }
        }
      })
      .catch(error => {
        if (!cancelled) {
          console.warn("Unable to read Electron backend state:", error)
        }
      })

    return () => {
      cancelled = true
    }
  }, [refreshDistros])

  const switchBackend = useCallback(
    async (target: BackendTarget): Promise<void> => {
      const activeBridge = getDesktopBridge()
      if (!activeBridge) {
        return
      }
      if (backendState && isSameBackendTarget(backendState.target, target)) {
        return
      }
      setIsSwitching(true)
      setSwitchError(null)
      try {
        const nextState = await activeBridge.switchBackend(target)
        setBackendState(nextState)
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to switch backend host"
        setSwitchError(message)
      } finally {
        setIsSwitching(false)
      }
    },
    [backendState]
  )

  const pickFolder = useCallback(async (): Promise<string | null> => {
    const activeBridge = getDesktopBridge()
    if (!activeBridge) {
      return null
    }
    return activeBridge.pickFolder()
  }, [])

  const clearSwitchError = useCallback((): void => {
    setSwitchError(null)
  }, [])

  return {
    isElectron,
    backendState,
    wslDistros,
    wslError,
    isLoadingDistros,
    isSwitching,
    switchError,
    refreshDistros,
    switchBackend,
    pickFolder,
    clearSwitchError,
  }
}
