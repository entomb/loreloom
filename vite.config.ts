import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src/client"),
      "@shared": path.resolve(import.meta.dirname, "src/shared"),
    },
  },
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react-dom") || id.includes("node_modules/react/")) {
            return "react-vendor"
          }
          if (
            id.includes("node_modules/@base-ui") ||
            id.includes("node_modules/cmdk") ||
            id.includes("node_modules/react-resizable-panels")
          ) {
            return "ui-vendor"
          }
          if (
            id.includes("node_modules/@tiptap") ||
            id.includes("node_modules/prosemirror-") ||
            id.includes("node_modules/marked")
          ) {
            return "editor-vendor"
          }
          return undefined
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
  },
})
