import { defineConfig } from "vite"
import nodeExternals from "rollup-plugin-node-externals"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const src = path => new URL(path, import.meta.url).pathname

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

export default defineConfig({
  build: {
    lib: {
      formats: ["es"],
      entry: {
        "index": src("./src/index.mts")
      },
      fileName: (format, name) => `${name}.mjs`
    },
    sourcemap: true,
    minify: false,
    reportCompressedSize: false,
    target: "esnext"
  },
  plugins: [
    nodeExternals(),
    emitDeclarations
  ],
  test: {
    include: [
      "./src/**/*.test.{mts,tsx}"
    ]
  }
})
