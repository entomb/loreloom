import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import type { Plugin } from "vite"
import { defineConfig } from "vite"
import { loreloomHelpPlugin } from "./scripts/help-vite-plugin.js"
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

const rootDir = import.meta.dirname

export default defineConfig({
  root: path.resolve(rootDir, "src/client"),
  publicDir: path.resolve(rootDir, "src/client/public"),
  plugins: [react(), tailwindcss(), loreloomBootThemePlugin(), loreloomHelpPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "src/client"),
      "@shared": path.resolve(rootDir, "src/shared"),
    },
  },
  build: {
    outDir: path.resolve(rootDir, "dist/client"),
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
          if (id.includes("node_modules/@milkdown")) {
            return "milkdown-vendor"
          }
          if (id.includes("node_modules/@vue") || id.includes("node_modules/vue/")) {
            return "vue-vendor"
          }
          if (
            id.includes("node_modules/@codemirror/state") ||
            id.includes("node_modules/@codemirror/view") ||
            id.includes("node_modules/@codemirror/language/") ||
            id.includes("node_modules/@codemirror/commands") ||
            id.includes("node_modules/@codemirror/autocomplete") ||
            id.includes("node_modules/@codemirror/search") ||
            id.includes("node_modules/@codemirror/lint") ||
            id.includes("node_modules/codemirror/") ||
            id.includes("node_modules/@lezer/common") ||
            id.includes("node_modules/@lezer/highlight") ||
            id.includes("node_modules/@lezer/lr")
          ) {
            return "codemirror-vendor"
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
