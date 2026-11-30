import fs from "node:fs/promises"
import type { Dirent } from "node:fs"
import path from "node:path"
import { createServer, parseSync, Visitor, type DevEnvironment, type HtmlTagDescriptor, type Plugin, type ResolvedConfig, type Rolldown, type ViteDevServer } from "vite"
import mdx, { type Options as MDXOptions } from "@mdx-js/rollup"
import { createProcessor } from "@mdx-js/mdx"

const excludeEntry = (entry: Dirent, directory?: string) =>
  entry.isDirectory() && entry.name == "node_modules"

const getHtmlRenderFiles = async (
  directory: string,
  htmlRenderFileExtention: RegExp,
  maxDepth = Infinity
): Promise<string[]> => {
  if (maxDepth < 1)
    return []

  try {
    const entries = await fs.readdir(directory, { withFileTypes: true })
    const unflattenedFiles = await Promise.all(
      entries
        .map(async entry => {
          if (excludeEntry(entry, directory))
            return []

          const entryPath = path.join(directory, entry.name)

          if (entry.isDirectory())
            return getHtmlRenderFiles(entryPath, htmlRenderFileExtention, maxDepth - 1)
          if (htmlRenderFileExtention.test(entry.name))
            return [entryPath]

          return []
        })
    )
    return unflattenedFiles.flat()
  }
  catch {
    return []
  }
}

type HtmlRenderFileComponentsExport = {
  [componentName: string]: unknown
}
type HtmlRenderFileDefaultExport = (
  props?: {
    components?: HtmlRenderFileComponentsExport,
  }
) => unknown

type HtmlRenderFileModule = {
  default?: HtmlRenderFileDefaultExport,
  components?: HtmlRenderFileComponentsExport
}

const renderHtml = async (viteDevServer: ViteDevServer, htmlRenderFile: string | undefined) => {
  if (!htmlRenderFile)
    return

  const module: HtmlRenderFileModule = await viteDevServer.ssrLoadModule(htmlRenderFile)
  const { default: render, components } = module
  const rendered = await render?.({ components })
  if (rendered)
    return rendered + ""
}

export const bruhDev = ({
  htmlRenderFileExtention,
  root
}: {
  htmlRenderFileExtention: RegExp
  root?: string
}): Plugin => {
  let config: ResolvedConfig

  const urlToHtmlRenderFile = async (url = "") => {
    const resolvedRoot = root || path.resolve(config.root || "")
    // Pages are found by path alone, without any query or hash
    let urlPath: string
    try {
      urlPath = decodeURIComponent(new URL(url, "http://localhost").pathname)
    }
    catch {
      return
    }

    const pathname = path.join(resolvedRoot, path.normalize(urlPath))
    const htmlRenderFiles = await getHtmlRenderFiles(path.dirname(pathname), htmlRenderFileExtention, 2)
    for (const htmlRenderFile of htmlRenderFiles) {
      const htmlRenderFileName = htmlRenderFile.replace(htmlRenderFileExtention, "")
      if (
        htmlRenderFileName === pathname ||
        htmlRenderFileName === path.join(pathname, "index")
      )
        return htmlRenderFile
    }
  }

  return {
    name: "bruh:dev",
    apply: "serve",
    enforce: "pre",

    configResolved(resolvedConfig) {
      config = resolvedConfig
    },

    configureServer(viteDevServer) {
      viteDevServer.middlewares.use(async (req, res, next) => {
        try {
          const htmlRenderFile = await urlToHtmlRenderFile(req.url)
          const rendered = await renderHtml(viteDevServer, htmlRenderFile)
          if (rendered) {
            const transformedHTML = await viteDevServer.transformIndexHtml(req.url ?? "", rendered + "")

            res.setHeader("Content-Type", "text/html")
            return res.end(transformedHTML)
          }
          next()
        }
        catch (e) {
          const error = e as Error

          viteDevServer.ssrFixStacktrace(error)
          console.error(error)

          res.statusCode = 500
          return res.end(error.stack)
        }
      })
    }
  }
}

export const bruhBuild = ({
  htmlRenderFileExtention,
  root
}: {
  htmlRenderFileExtention: RegExp
  root?: string
}): Plugin => {
  let viteDevServer: ViteDevServer
  let config: ResolvedConfig
  // The root as the config gives it, which Vite may resolve to its real path
  let givenRoot: string

  const idToHtmlRenderFile = new Map<string, string>()

  return {
    name: "bruh:build",
    apply: "build",
    enforce: "pre",

    configResolved(resolvedConfig) {
      config = resolvedConfig
    },

    async buildStart() {
      viteDevServer = await createServer()
    },

    async resolveId(source) {
      if (!htmlRenderFileExtention.test(source))
        return

      // Under the root as Vite resolved it, which names each page by where it is in the site
      const id = path.join(config.root, path.relative(givenRoot, source)).replace(htmlRenderFileExtention, ".html")
      idToHtmlRenderFile.set(id, source)
      return id
    },

    async load(id) {
      const htmlRenderFile = idToHtmlRenderFile.get(id)
      if (!htmlRenderFile)
        return

      const rendered = await renderHtml(viteDevServer, htmlRenderFile)
      return {
        code: rendered ?? "",
        map: ""
      }
    },

    async closeBundle() {
      return viteDevServer.close()
    },

    // Add all page render files to the build inputs
    async config(config) {
      givenRoot = path.resolve(config.root || "")
      const resolvedRoot = root || givenRoot
      const htmlRenderFiles = await getHtmlRenderFiles(resolvedRoot, htmlRenderFileExtention)

      const input = Object.fromEntries(
        htmlRenderFiles
          .map(pathname => {
            const name = path.relative(resolvedRoot, pathname).replace(htmlRenderFileExtention, "")
            return [name, pathname]
          })
      )

      return {
        build: {
          rolldownOptions: {
            input
          }
        }
      }
    }
  }
}

export type ManifestOptions = {
  /** When this build was made (ISO 8601, so releases sort as text), the same for every page of it */
  release:    string
  /** When it was published again after it was built, as a rollback is */
  published?: string
  /**
   * The `rel` of the links naming code a page loads later. One a browser does nothing with, by default, so a page
   * is told what to keep without being made to fetch it
   */
  rel?:       string
}

/**
 * Makes each built page's head its release manifest, as `bruh/sw/manifest` reads it: when it was built, and all
 * the code it can come to run. Vite's head names the code a page starts with; what it imports later, the
 * stylesheets of that, and the scripts of its workers are named too, each as a link. A data file is a link with
 * a `data-name` that the page wrote itself, and one that isn't a built asset fails the build, as a page that
 * could never load it
 */
export const bruhManifest = ({ release, published, rel = "later" }: ManifestOptions): Plugin => {
  let config: ResolvedConfig

  return {
    name: "bruh:manifest",
    apply: "build",

    configResolved(resolvedConfig) {
      config = resolvedConfig
    },

    transformIndexHtml: {
      order: "post",
      handler(html, { bundle, chunk, path: page }) {
        const meta = (name: string, content: string): HtmlTagDescriptor =>
          ({ tag: "meta", attrs: { name, content }, injectTo: "head" })
        const tags = [
          ...html.includes(`<meta name="release"`) ? [] : [meta("release", release)],
          ...published === undefined || html.includes(`<meta name="published"`) ? [] : [meta("published", published)]
        ]
        if (!bundle)
          return tags

        const assets = `${config.base}${config.build.assetsDir}/`
        const missing = [...html.matchAll(/<link\b[^>]*>/g)]
          .map(([tag]) => ({ name: tag.match(/data-name="([^"]*)"/)?.[1], href: tag.match(/href="([^"]*)"/)?.[1] }))
          .filter(({ name, href }) => name !== undefined && !(href?.startsWith("__VITE_ASSET__") || href?.startsWith(assets)))
        if (missing.length)
          throw new Error(`${page} names data that isn't a built asset: ${missing.map(({ name, href }) => `${name} (${href})`).join(", ")}`)
        if (!chunk)
          return tags

        /** The chunks reached from the page's own, by its static imports and, if asked, its dynamic ones too */
        const reached = (isLater: boolean) => {
          const chunks: Rolldown.OutputChunk[] = [chunk]
          for (const { imports, dynamicImports } of chunks)
            for (const name of isLater ? [...imports, ...dynamicImports] : imports) {
              const found = bundle[name]
              if (found?.type === "chunk" && !chunks.includes(found))
                chunks.push(found)
            }
          return chunks
        }
        const initial = new Set(reached(false))
        const all = reached(true)
        const later = all.filter(found => !initial.has(found))
        // A worker's script is a file of its own that only the code starting it names
        const named = Object.keys(bundle).filter(fileName =>
          /\.m?js$/.test(fileName) && !all.some(found => found.fileName === fileName) && all.some(({ code }) => code.includes(fileName))
        )
        const styles = later.flatMap(found => [...found.viteMetadata?.importedCss ?? []])
        return [
          ...tags,
          ...[...new Set([...later.map(({ fileName }) => fileName), ...styles, ...named])]
            .map((fileName): HtmlTagDescriptor => ({ tag: "link", attrs: { rel, href: `${config.base}${fileName}` }, injectTo: "head" }))
        ]
      }
    }
  }
}

export type RPCOptions = {
  /** The path server functions are served under, as `serve` in bruh/rpc is told: "/rpc" by default */
  base?:    string
  /** Which modules are server modules: those named like `api.server.mts` by default */
  include?: RegExp
}

const SERVER_MODULE = /\.server\.m?[jt]sx?$/

const parse = (file: string, code: string) =>
  parseSync(file, code, { lang: /x$/.test(file) ? "tsx" : "ts", sourceType: "module" })

/** The names a module exports as values, which a server module's are its functions */
const exportsOf = (file: string, code: string) =>
  parse(file, code).module.staticExports
    .flatMap(({ entries }) => entries)
    .flatMap(({ exportName, isType, moduleRequest }) => {
      if (!isType && moduleRequest && exportName.kind === "None")
        throw new Error(`${file} re-exports everything from ${moduleRequest.value}, so its functions can't be known: name them`)
      return isType || exportName.kind !== "Name" ? [] : [exportName.name!]
    })

const SKIPPED = /^(node_modules|dist|__tests__|\..*)$/

/** A module of the app's own under `root`, not a dependency, a build, or a test */
const isSource = (root: string, file: string) =>
  /\.(m?[jt]sx?|mdx)$/.test(file) && !/\.(?:test|spec|d)\.[mc]?[jt]sx?$/.test(file) && !path.relative(root, file).split(path.sep).some(part => SKIPPED.test(part))

/** Every module of the app's own under `directory` */
const sourceFiles = async (root: string, directory = root): Promise<string[]> => {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => [])
  const found = await Promise.all(entries.map(async entry => {
    const at = path.join(directory, entry.name)
    if (entry.isDirectory())
      return SKIPPED.test(entry.name) ? [] : sourceFiles(root, at)
    return isSource(root, at) ? [at] : []
  }))
  return found.flat()
}

/** An imported name, or "*" for all of a module's (a namespace or `export *`) */
const nameOf = ({ kind, name }: { kind: string, name: string | null }) =>
  kind === "Name" ? name! : kind === "Default" ? "default" : "*"

/** Where a module request leads, as Vite resolves it: through aliases and package.json `imports` too */
type Resolve = (request: string, importer: string) => Promise<string | undefined>

/** What a module imports from server modules, by each one's path: the names, or "*" for all of them */
const importsOf = async (file: string, include: RegExp, resolve: Resolve) => {
  const text = await fs.readFile(file, "utf8")
  // An MDX page's imports are in its ESM blocks
  const code = file.endsWith(".mdx")
    ? createProcessor().parse(text).children.flatMap(node => node.type === "mdxjsEsm" ? [node.value] : []).join("\n")
    : text
  const parsed = parse(file, code)
  const { module } = parsed
  const requests: [string, string[]][] = [
    ...module.staticImports.map(({ moduleRequest, entries }): [string, string[]] =>
      [moduleRequest.value, entries.flatMap(({ importName, isType }) => isType ? [] : [nameOf(importName)])]),
    ...module.staticExports.flatMap(({ entries }) => entries.flatMap(({ moduleRequest, importName, isType }): [string, string[]][] =>
      moduleRequest && !isType ? [[moduleRequest.value, [nameOf(importName)]]] : [])),
  ]
  if (module.dynamicImports.length)
    new Visitor({
      ImportExpression({ source }) {
        if (source.type === "Literal" && typeof source.value === "string")
          requests.push([source.value, ["*"]])
        else if (source.type === "TemplateLiteral" && !source.expressions.length && source.quasis[0].value.cooked != null)
          requests.push([source.quasis[0].value.cooked, ["*"]])
      }
    }).visit(parsed.program)
  const imported: Record<string, string[]> = {}
  for (const [request, names] of requests) {
    // Nothing for types alone
    if (!names.length)
      continue
    const target = await resolve(request, file)
    if (target && include.test(target) && !target.includes("/node_modules/"))
      imported[target] = [...new Set([...imported[target] ?? [], ...names])].sort()
  }
  return imported
}

const VIRTUAL = "\0virtual:bruh/rpc"

/**
 * Server functions without writing their wiring: in the browser's code, a server module's imports are its functions
 * as bruh/rpc's `remote` calls them, so `import { setBio } from "./profile.server.mts"` calls the server. On the
 * server, `virtual:bruh/rpc` exports the functions the app's other modules (MDX pages included) import from server
 * modules, and their `base`, to mount as `serve(functions, { base })`: a function nothing imports isn't served.
 * Imports are followed as Vite resolves them, and in dev, the module is made again once what's imported changes.
 * Everything here is a line or two by hand without Vite
 */
export const bruhRPC = ({ base = "/rpc", include = SERVER_MODULE }: RPCOptions = {}): Plugin => {
  let config: ResolvedConfig
  // What the virtual module was last made of: each module's imports from server modules, and each imported server
  // module's exports, as JSON. Undefined until it's made
  const registry = new WeakMap<object, Map<string, string>>()

  /** What of `file` the virtual module is made of, as JSON: a server module's exports, or another's imports */
  const partOf = async (file: string, resolve: Resolve) => {
    if (include.test(file))
      return JSON.stringify(exportsOf(file, await fs.readFile(file, "utf8")))
    const imported = await importsOf(file, include, resolve)
    return Object.keys(imported).length ? JSON.stringify(imported) : undefined
  }

  const invalidate = async (environment: DevEnvironment, file: string, type: "create" | "update" | "delete") => {
    const made = registry.get(environment)
    if (!made || !isSource(config.root, file))
      return
    const resolve: Resolve = async (request, importer) => (await environment.pluginContainer.resolveId(request, importer))?.id
    // A new target can make an existing unresolved import resolve. Check the registry again on creation.
    const newTarget = type === "create" && include.test(file)
    if (!newTarget && include.test(file) && !made.has(file))
      return
    const part = type === "delete" ? undefined : await partOf(file, resolve).catch(String)
    if (!newTarget && part === made.get(file))
      return
    const graph = environment.moduleGraph
    const module = graph.getModuleById(VIRTUAL)
    if (module)
      graph.invalidateModule(module)
    return module
  }

  return {
    name: "bruh:rpc",
    enforce: "pre",

    configResolved(resolvedConfig) {
      config = resolvedConfig
    },

    resolveId(source) {
      if (source === "virtual:bruh/rpc")
        return VIRTUAL
    },

    async hotUpdate({ file, type, modules }) {
      const module = await invalidate(this.environment, file, type)
      if (module)
        return [...new Set([...modules, module])]
    },

    // Vite omits hotUpdate when HMR is disabled. A later SSR load still needs the fresh registry.
    async watchChange(file, { event }) {
      if (config.server.hmr === false && this.environment.mode === "dev")
        await invalidate(this.environment, file, event)
    },

    async load(id) {
      if (id === VIRTUAL) {
        const resolve: Resolve = async (request, importer) => (await this.resolve(request, importer))?.id
        const parts = new Map<string, string>()
        const imported = new Map<string, Set<string>>()
        for (const file of await sourceFiles(config.root)) {
          // A server module importing another is the server calling itself
          if (include.test(file))
            continue
          const found = await importsOf(file, include, resolve)
          if (Object.keys(found).length)
            parts.set(file, JSON.stringify(found))
          for (const [target, names] of Object.entries(found))
            imported.set(target, new Set([...imported.get(target) ?? [], ...names]))
        }
        // Each module's functions that are imported, as only what it exports as a value is a function
        const modules = await Promise.all([...imported.keys()].sort().map(async file => {
          const names = imported.get(file)!
          const exported = exportsOf(file, await fs.readFile(file, "utf8"))
          parts.set(file, JSON.stringify(exported))
          return { file, names: exported.filter(name => names.has("*") || names.has(name)) }
        }))
        // A name in two modules would be one function shadowing another
        const seen = new Map<string, string>()
        for (const { file, names } of modules)
          for (const name of names) {
            if (seen.has(name))
              throw new Error(`${name} is a server function of both ${seen.get(name)} and ${file}`)
            seen.set(name, file)
          }
        registry.set(this.environment, parts)
        const served = modules.flatMap(({ names }, i) => names.map(name => `${JSON.stringify(name)}: m${i}[${JSON.stringify(name)}]`))
        return [
          ...modules.map(({ file }, i) => `import * as m${i} from ${JSON.stringify(file)}`),
          `export const base = ${JSON.stringify(base)}`,
          `export const functions = { ${served.join(", ")} }`
        ].join("\n")
      }

      const file = id.split("?")[0]
      if (this.environment.config.consumer !== "client" || !include.test(file) || file.includes("/node_modules/"))
        return
      // In the browser, only stubs: none of the server's code, nor what it imports
      const names = exportsOf(file, await fs.readFile(file, "utf8"))
      return [
        `import { remote } from "bruh/rpc"`,
        `const functions = remote(${JSON.stringify(base)})`,
        ...names.map(name => `export const ${name} = functions.${name}`)
      ].join("\n")
    }
  }
}

export const bruhJSX = (): Plugin => {
  return {
    name: "bruh:jsx",

    config() {
      return {
        oxc: {
          jsx: { runtime: "automatic" }
        }
      }
    }
  }
}

export const bruh = ({
  htmlRenderFileExtention = /\.html\.(m?[jt]sx?|mdx?)?$/,
  root,
  mdxOptions = {},
  manifest,
  rpc = {}
}: {
  htmlRenderFileExtention?: RegExp
  root?: string
  mdxOptions?: MDXOptions
  /** Makes each built page's head its release manifest (see `bruhManifest`) */
  manifest?: ManifestOptions
  /** Server functions (see `bruhRPC`), or `false` for none */
  rpc?: RPCOptions | false
} = {}) =>
  [
    mdx({
      ...mdxOptions,
      jsxRuntime: "automatic",
      jsxImportSource: "bruh/server",
      elementAttributeNameCase: "html"
    }) as Plugin,
    bruhDev({
      htmlRenderFileExtention,
      root
    }),
    bruhBuild({
      htmlRenderFileExtention,
      root
    }),
    bruhJSX(),
    ...rpc ? [bruhRPC(rpc)] : [],
    ...manifest ? [bruhManifest(manifest)] : []
  ]

export default bruh
