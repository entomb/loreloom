import { useCallback, useEffect, useState } from "react"
import type { BackendState, BackendTarget, DesktopOpenFileTarget } from "@shared/desktop-types"
import { getDesktopBridge, isSameBackendTarget } from "@/lib/desktop-bridge"

export interface DesktopBackendController {
  isElectron: boolean
  backendState: BackendState | null
  wslDistros: string[]
  wslError: string | null
  isLoadingDistros: boolean
  isSwitching: boolean
  isCrashed: boolean
  crashError: string | null
  switchError: string | null
  refreshDistros: () => Promise<void>
  switchBackend: (target: BackendTarget) => Promise<void>
  restartBackend: () => Promise<void>
  pickFolder: () => Promise<string | null>
  pickFile: () => Promise<DesktopOpenFileTarget | null>
  clearSwitchError: () => void
}

/**
 * Manages Electron desktop IPC state (active Local/WSL backend, WSL distro enumeration,
 * push crash/state updates, backend switching, and native OS folder picking). Stays a zero-cost no-op in browser mode.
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
    const unsubscribe =
      typeof activeBridge.onBackendStateChanged === "function"
        ? activeBridge.onBackendStateChanged(nextState => {
            if (!cancelled) {
              setBackendState(nextState)
            }
          })
        : null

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
      unsubscribe?.()
    }
  }, [refreshDistros])

  const switchBackend = useCallback(
    async (target: BackendTarget): Promise<void> => {
      const activeBridge = getDesktopBridge()
      if (!activeBridge) {
        return
      }
      if (backendState && backendState.status !== "crashed" && isSameBackendTarget(backendState.target, target)) {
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

  const restartBackend = useCallback(async (): Promise<void> => {
    if (!backendState) {
      return
    }
    await switchBackend(backendState.target)
  }, [backendState, switchBackend])

  const pickFolder = useCallback(async (): Promise<string | null> => {
    const activeBridge = getDesktopBridge()
    if (!activeBridge) {
      return null
    }
    return activeBridge.pickFolder()
  }, [])

  const pickFile = useCallback(async (): Promise<DesktopOpenFileTarget | null> => {
    const activeBridge = getDesktopBridge()
    if (!activeBridge || typeof activeBridge.pickFile !== "function") {
      return null
    }
    return activeBridge.pickFile()
  }, [])

  const clearSwitchError = useCallback((): void => {
    setSwitchError(null)
  }, [])

  const isCrashed = backendState?.status === "crashed"
  const crashError = isCrashed ? (backendState.crashError ?? "Backend process exited unexpectedly.") : null

  return {
    isElectron,
    backendState,
    wslDistros,
    wslError,
    isLoadingDistros,
    isSwitching,
    isCrashed,
    crashError,
    switchError,
    refreshDistros,
    switchBackend,
    restartBackend,
    pickFolder,
    pickFile,
    clearSwitchError,
  }
}
