import { defineConfig } from "vite"
import nodeExternals from "rollup-plugin-node-externals"
import dts from "vite-plugin-dts"
import tsconfigPaths from "vite-tsconfig-paths"
import { playwright } from "@vitest/browser-playwright"
import { existsSync, readFileSync } from "node:fs"
import exportToSource from "./exportToSource.mjs"

const { exports } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const targetsOf = target =>
  typeof target === "string"
    ? [target]
    : Object.values(target).flatMap(targetsOf)

// Fails the build if any export (including its types) doesn't exist
const checkExports = {
  name: "check-exports",
  closeBundle() {
    const missing = targetsOf(exports).filter(path => !existsSync(new URL(path, import.meta.url)))
    if (missing.length)
      throw new Error(`Missing exports: ${missing.join(", ")}`)
  }
}

export default defineConfig({
  build: {
    lib: {
      formats: ["es"],
      entry: exportToSource,
      fileName: (format, name) => `${name}.mjs`
    },
    sourcemap: true,
    minify: false,
    reportCompressedSize: false,
    target: "esnext"
  },
  plugins: [
    nodeExternals(),
    tsconfigPaths(),
    dts({
      outDir: "./dist/types/",
      exclude: [
        "./src/**/*.test.*",
        "./src/**/*.test-d.*",
        "./src/**/*.bench.*"
      ]
    }),
    checkExports
  ],
  test: {
    include: [
      "./src/**/*.test.{mts,tsx}"
    ],
    // So a stalled headless browser fails a test rather than the whole run
    testTimeout: 10_000,
    hookTimeout: 10_000,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          // For tests that something is garbage
          execArgv: ["--expose-gc"],
          exclude: [
            "./src/**/*.browser.test.*",
            "./src/**/*.test-d.*"
          ],
          benchmark: {
            exclude: [
              "./src/**/*.browser.bench.*"
            ]
          },
        }
      },
      {
        extends: true,
        test: {
          name: "browser",
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [
              {
                browser: "chromium",
                // For tests that something is garbage
                provider: playwright({ launchOptions: { args: ["--js-flags=--expose-gc"] } })
              },
              { browser: "webkit" },
              { browser: "firefox" }
            ]
          },
          exclude: [
            "./src/**/*.server.test.*",
            "./src/**/*.test-d.*"
          ],
          benchmark: {
            exclude: [
              "./src/**/*.server.bench.*"
            ]
          }
        }
      },
      {
        extends: true,
        test: {
          name: "typecheck",
          include: [
            "./src/**/*.test-d.mts"
          ],
          typecheck: {
            enabled: true,
            only: true,
            ignoreSourceErrors: true,
            include: [
              "./src/**/*.test-d.mts"
            ]
          }
        }
      }
    ]
  }
})
