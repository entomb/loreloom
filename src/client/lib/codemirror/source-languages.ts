import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language"

/**
 * Curated registry of 15 common fenced code-block languages shared across Milkdown Rich code blocks
 * and CodeMirror 6 Source mode. Each grammar loads on demand via dynamic `import()` so plain Markdown
 * pays zero extra bundle cost and Vite automatically code-splits each language chunk (eliminating the
 * 112 unused grammars from `@codemirror/language-data`).
 */
export const SOURCE_CODE_LANGUAGES: readonly LanguageDescription[] = [
  LanguageDescription.of({
    name: "JavaScript",
    alias: ["js", "mjs", "cjs", "ecmascript"],
    extensions: ["js", "mjs", "cjs"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript()),
  }),
  LanguageDescription.of({
    name: "TypeScript",
    alias: ["ts", "mts", "cts"],
    extensions: ["ts", "mts", "cts"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript({ typescript: true })),
  }),
  LanguageDescription.of({
    name: "JSX",
    alias: ["jsx"],
    extensions: ["jsx"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript({ jsx: true })),
  }),
  LanguageDescription.of({
    name: "TSX",
    alias: ["tsx"],
    extensions: ["tsx"],
    load: () => import("@codemirror/lang-javascript").then(m => m.javascript({ jsx: true, typescript: true })),
  }),
  LanguageDescription.of({
    name: "JSON",
    alias: ["json", "jsonc", "json5"],
    extensions: ["json", "jsonc"],
    load: () => import("@codemirror/lang-json").then(m => m.json()),
  }),
  LanguageDescription.of({
    name: "HTML",
    alias: ["html", "htm"],
    extensions: ["html", "htm"],
    load: () => import("@codemirror/lang-html").then(m => m.html()),
  }),
  LanguageDescription.of({
    name: "CSS",
    alias: ["css"],
    extensions: ["css"],
    load: () => import("@codemirror/lang-css").then(m => m.css()),
  }),
  LanguageDescription.of({
    name: "Python",
    alias: ["py", "python", "python3"],
    extensions: ["py"],
    load: () => import("@codemirror/lang-python").then(m => m.python()),
  }),
  LanguageDescription.of({
    name: "SQL",
    alias: ["sql", "postgres", "postgresql", "sqlite", "mysql"],
    extensions: ["sql"],
    load: () => import("@codemirror/lang-sql").then(m => m.sql()),
  }),
  LanguageDescription.of({
    name: "YAML",
    alias: ["yaml", "yml"],
    extensions: ["yaml", "yml"],
    load: () => import("@codemirror/lang-yaml").then(m => m.yaml()),
  }),
  LanguageDescription.of({
    name: "Rust",
    alias: ["rust", "rs"],
    extensions: ["rs"],
    load: () => import("@codemirror/lang-rust").then(m => m.rust()),
  }),
  LanguageDescription.of({
    name: "Go",
    alias: ["go", "golang"],
    extensions: ["go"],
    load: () => import("@codemirror/lang-go").then(m => m.go()),
  }),
  LanguageDescription.of({
    name: "XML",
    alias: ["xml", "svg"],
    extensions: ["xml", "svg"],
    load: () => import("@codemirror/lang-xml").then(m => m.xml()),
  }),
  LanguageDescription.of({
    name: "Shell",
    alias: ["bash", "sh", "zsh", "shell", "console"],
    extensions: ["sh", "bash", "zsh"],
    load: async () => {
      const { shell } = await import("@codemirror/legacy-modes/mode/shell")
      return new LanguageSupport(StreamLanguage.define(shell))
    },
  }),
  LanguageDescription.of({
    name: "Diff",
    alias: ["diff", "patch"],
    extensions: ["diff", "patch"],
    load: async () => {
      const { diff } = await import("@codemirror/legacy-modes/mode/diff")
      return new LanguageSupport(StreamLanguage.define(diff))
    },
  }),
]

/** Creates the CodeMirror 6 Markdown language extension with lazy-loaded fenced code-block grammars. */
export function createSourceMarkdownLanguage() {
  return markdown({
    base: markdownLanguage,
    codeLanguages: [...SOURCE_CODE_LANGUAGES],
  })
}
