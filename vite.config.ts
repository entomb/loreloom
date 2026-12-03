import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import type { Plugin } from "vite"
import { defineConfig } from "vite"
import { getBootThemeConfig } from "./src/shared/settings-schema.js"

const BOOT_THEME_CONFIG_PLACEHOLDER = "__LORELOOM_BOOT_THEME_CONFIG__"

function loreloomBootThemePlugin(): Plugin {
  return {
    name: "loreloom-boot-theme-config",
    transformIndexHtml(html) {
      const serialized = JSON.stringify(getBootThemeConfig()).replace(/</g, String.raw`\u003c`)
      return html.replace(BOOT_THEME_CONFIG_PLACEHOLDER, serialized)
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), loreloomBootThemePlugin()],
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
          if (
            id.includes("node_modules/react-dom") ||
            id.includes("node_modules/react/") ||
            id.includes("node_modules/scheduler")
          ) {
            return "react-vendor"
          }
          if (
            id.includes("node_modules/@base-ui") ||
            id.includes("node_modules/cmdk") ||
            id.includes("node_modules/react-resizable-panels") ||
            id.includes("node_modules/@headless-tree") ||
            id.includes("node_modules/lucide-react")
          ) {
            return "ui-vendor"
          }
          if (
            id.includes("node_modules/prosemirror-") ||
            id.includes("node_modules/orderedmap") ||
            id.includes("node_modules/rope-sequence") ||
            id.includes("node_modules/w3c-keyname")
          ) {
            return "prosemirror-vendor"
          }
          if (id.includes("node_modules/@tiptap") || id.includes("node_modules/linkifyjs")) {
            return "tiptap-vendor"
          }
          if (
            id.includes("node_modules/marked") ||
            id.includes("node_modules/react-markdown") ||
            id.includes("node_modules/remark-") ||
            id.includes("node_modules/rehype-") ||
            id.includes("node_modules/unified") ||
            id.includes("node_modules/micromark") ||
            id.includes("node_modules/mdast-") ||
            id.includes("node_modules/hast-") ||
            id.includes("node_modules/unist-") ||
            id.includes("node_modules/vfile") ||
            id.includes("node_modules/property-information") ||
            id.includes("node_modules/decode-named-character-reference") ||
            id.includes("node_modules/character-entities")
          ) {
            return "markdown-vendor"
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
