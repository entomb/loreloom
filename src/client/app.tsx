import { IdeShell } from "@/components/ide-shell"
import { LoreloomClientProvider } from "@/lib/api-context"

/** Root Loreloom client application component. */
export function App() {
  return (
    <LoreloomClientProvider>
      <IdeShell />
    </LoreloomClientProvider>
  )
}
