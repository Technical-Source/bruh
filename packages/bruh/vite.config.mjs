import { defineConfig } from "vite"
import nodeExternals from "rollup-plugin-node-externals"
import { playwright } from "@vitest/browser-playwright"
import { existsSync, readFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import exportToSource from "./exportToSource.mjs"

const { exports } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const targetsOf = target =>
  typeof target === "string"
    ? [target]
    : Object.values(target).flatMap(targetsOf)

// Writes dist/types with tsc itself (tsconfig.build.json), as TypeScript 7 has no JS API for a plugin to drive
const emitDeclarations = {
  name: "emit-declarations",
  closeBundle() {
    const tsc = new URL("./bin/tsc", pathToFileURL(createRequire(import.meta.url).resolve("typescript/package.json")))
    execFileSync(process.execPath, [fileURLToPath(tsc), "-p", "tsconfig.build.json", "--emitDeclarationOnly"], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      stdio: "inherit"
    })
  }
}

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
  resolve: {
    tsconfigPaths: true
  },
  build: {
    lib: {
      formats: ["es"],
      entry: exportToSource,
      fileName: (format, name) => `${name}.mjs`
    },
    // The docs are in the types. Rolldown would keep them in the code too, which esbuild never did
    rolldownOptions: {
      output: { comments: { jsdoc: false } }
    },
    sourcemap: true,
    minify: false,
    reportCompressedSize: false,
    target: "esnext"
  },
  plugins: [
    nodeExternals(),
    emitDeclarations,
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
            "./src/**/*.test-d.{mts,tsx}"
          ],
          typecheck: {
            enabled: true,
            only: true,
            ignoreSourceErrors: true,
            include: [
              "./src/**/*.test-d.{mts,tsx}"
            ]
          },
          // vitest 5 gives every project a bench run, and the benchmarks run under node
          benchmark: {
            include: []
          }
        }
      }
    ]
  }
})
