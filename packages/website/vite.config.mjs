import { readdir, readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { createRequire } from "node:module"
import { defineConfig } from "vite"
import bruh from "vite-plugin-bruh"
import ts from "typescript"

import { visit } from "unist-util-visit"
import { h } from "hastscript"
import { fromHtml } from "hast-util-from-html"
import { toString } from "hast-util-to-string"

import rehypeStarryNight from "rehype-starry-night"
import rehypeTwoslash from "rehype-twoslash"
import remarkGfm from "remark-gfm"

import { all } from "@wooorm/starry-night"

// Every TypeScript example is checked as it's built, with bruh's JSX in the browser unless it says otherwise. twoslash
// takes TypeScript's JS API, which TypeScript 7 doesn't have, so this site has a TypeScript of its own
const twoslash = {
  tsModule: ts,
  tsLibDirectory: dirname(createRequire(import.meta.url).resolve("typescript")),
  compilerOptions: {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts", "lib.dom.asynciterable.d.ts"],
    jsx: ts.JsxEmit.ReactJSX,
    jsxImportSource: "bruh/browser",
    allowImportingTsExtensions: true,
    noEmit: true,
    verbatimModuleSyntax: true,
    strict: true,
    skipLibCheck: true,
    types: []
  }
}

export default defineConfig({
  appType: "mpa",
  plugins: [
    {
      name: "docs-pages",
      async configurePreviewServer(server) {
        const dist = resolve(server.config.root, server.config.build.outDir)
        const files = new Set(await readdir(dist, { recursive: true }))
        const missing = await readFile(resolve(dist, "404.html"))
        return () => server.middlewares.use((req, res, next) => {
          // Vite has resolved clean page URLs to their HTML filenames at this point.
          if (files.has(req.url.split("?")[0].slice(1))) return next()
          res.writeHead(404, { "content-type": "text/html; charset=utf-8" })
          res.end(req.method === "HEAD" ? undefined : missing)
        })
      },
      transformIndexHtml(_, { path }) {
        if (path === "/404.html")
          return [{ tag: "meta", attrs: { name: "robots", content: "noindex" } }]
        const url = new URL(path.replace(/\/index\.html$/, "/").replace(/\.html$/, ""), "https://bruhjs.com").href
        return [
          { tag: "link", attrs: { rel: "canonical", href: url } },
          { tag: "meta", attrs: { property: "og:url", content: url } }
        ]
      }
    },
    bruh({
      mdxOptions: {
        remarkPlugins: [remarkGfm],
        rehypePlugins: [
          rehypeCodeBlocks,
          [rehypeTwoslash, { directive: false, twoslash }],
          failOnTwoslash,
          // TypeScript and JavaScript are twoslash's, so these are for the rest
          [rehypeStarryNight, { grammars: all.filter(({ scopeName }) => ["source.css", "source.diff", "source.json", "source.mdx", "source.shell", "text.html.basic", "text.xml", "text.xml.svg"].includes(scopeName)) }]
        ]
      }
    })
  ]
})

/**
 * Each code block in a `<code->`, and an HTML one marked `live` with what it renders beside it, in a shadow root of
 * its own
 * @type {import("unified").Plugin}
 */
function rehypeCodeBlocks() {
  return tree => {
    visit(tree, { type: "element", tagName: "pre" }, (node, index, parent) => {
      const code = node.children[0]
      if (!parent || index === undefined || node.children.length > 1 || code?.type !== "element" || code.tagName !== "code")
        return
      const isLive = code.properties.className?.includes("language-html") && /\blive\b/.test(code.data?.meta ?? "")
      parent.children[index] = h("code-", [
        node,
        ...isLive ? [h("div", { slot: "rendered" }, [{ type: "element", tagName: "template", properties: { shadowrootmode: "open" }, children: [fromHtml(toString(node), { fragment: true })] }])] : []
      ])
    })
  }
}

/**
 * Fails the build on an example that doesn't typecheck, which twoslash only warns of
 * @type {import("unified").Plugin}
 */
function failOnTwoslash() {
  return (_, file) => {
    const failed = file.messages.filter(message => message.source === "rehype-twoslash")
    if (failed.length)
      throw new Error(failed.map(message => `${file.path}:${message.line}: ${message.cause?.message ?? message.reason}`).join("\n\n"))
  }
}
