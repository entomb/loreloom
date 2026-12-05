import { StudioErrorBoundary } from "@/components/shell/error-boundary"
import { IdeShell } from "@/components/shell/ide-shell"
import { ArticleSessionProvider } from "@/context/article-session-context"
import { StudioSettingsProvider } from "@/context/studio-settings-context"
import { WorkspaceProvider } from "@/context/workspace-context"
import { LoreloomClientProvider } from "@/lib/api-context"

/** Root Loreloom client application component. */
export function App() {
  return (
    <StudioErrorBoundary>
      <LoreloomClientProvider>
        <WorkspaceProvider>
          <StudioSettingsProvider>
            <ArticleSessionProvider>
              <IdeShell />
            </ArticleSessionProvider>
          </StudioSettingsProvider>
        </WorkspaceProvider>
      </LoreloomClientProvider>
    </StudioErrorBoundary>
  )
}
