import path from "node:path"
import { defineConfig } from "vitest/config"

const SHARED_EXCLUDE = ["node_modules", "dist", "out", "poc", ".poc", ".local"]

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src/client"),
      "@shared": path.resolve(import.meta.dirname, "src/shared"),
    },
  },
  test: {
    exclude: SHARED_EXCLUDE,
    globalSetup: ["./src/server/test-utils/vitest-xdg-setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "server-electron",
          environment: "node",
          include: ["src/server/**/*.test.ts", "src/electron/**/*.test.ts", "src/shared/**/*.test.ts"],
          exclude: SHARED_EXCLUDE,
          // Real git subprocess and watcher integration tests need >5s headroom on Windows CI runners.
          testTimeout: 15_000,
          hookTimeout: 15_000,
        },
      },
      {
        extends: true,
        test: {
          name: "client",
          environment: "happy-dom",
          include: ["src/client/**/*.test.{ts,tsx}"],
          exclude: SHARED_EXCLUDE,
        },
      },
    ],
  },
})
