import { useCallback, useEffect, useState } from "react"

export type ThemeMode = "dark" | "light"

const STORAGE_KEY = "loreloom-theme"

function readInitialTheme(): ThemeMode {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    if (stored === "light" || stored === "dark") {
      return stored
    }
  } catch {
    // Fall back to dark theme when storage is unavailable.
  }
  return "dark"
}

function applyThemeToDocument(theme: ThemeMode): void {
  const root = document.documentElement
  root.classList.toggle("dark", theme === "dark")
  root.dataset.theme = theme
}

/** Manages dark (default) and light IDE theming persisted in localStorage. */
export function useTheme(): {
  theme: ThemeMode
  setTheme: (next: ThemeMode) => void
  toggleTheme: () => void
} {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme)

  useEffect(() => {
    applyThemeToDocument(theme)
    try {
      window.localStorage.setItem(STORAGE_KEY, theme)
    } catch {
      // Ignore storage write errors in restricted browsing contexts.
    }
  }, [theme])

  const updateTheme = useCallback((next: ThemeMode) => {
    setTheme(next)
  }, [])

  const toggleTheme = useCallback(() => {
    setTheme(current => (current === "dark" ? "light" : "dark"))
  }, [])

  return { theme, setTheme: updateTheme, toggleTheme }
}
