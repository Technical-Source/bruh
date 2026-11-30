# `vite-plugin-bruh` - A vite plugin to integrate with bruh

## Install

`npm i -D vite-plugin-bruh` or use `npm init bruh` with the `vite` template to quickly get started.

## Use

Example `vite.config.mjs` file:
```javascript
import { defineConfig } from "vite"
import bruh from "vite-plugin-bruh"

export default defineConfig({
  plugins: [
    bruh({
      // Regex for the page render file extention
      // Defaults to /\.html\.(m?[jt]sx?|mdx?)?$/
      htmlRenderFileExtention,
      // Absolute path of the root pages directory
      // Defaults to vite's root
      root,
      // Options for the MDX compiler (@mdx-js/rollup)
      // e.g. { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeStarryNight] }
      mdxOptions,
      // Makes each built page's head its release manifest, as bruh/sw/manifest reads it
      manifest: { release: new Date().toISOString() },
      // Server functions: a *.server.mts module's imports in the page call it through bruh/rpc,
      // and virtual:bruh/rpc gives the server what's imported, to serve under `base`. false for none
      rpc: { base: "/rpc" }
    })
  ]
})
```

This allows you to use the typical `vite` for development and `vite build` for production.
`vite-plugin-bruh` will automatically allow you to prerender html files before vite sees them.

Here is an example project structure:
```
.
├── index.css
├── index.html.jsx
├── index.mjs
├── package-lock.json
├── package.json
└── vite.config.mjs
```

RPC discovery scans source files under the Vite root, including unreferenced files and barrels. A named value import or re-export registers that name. A namespace import, star re-export, or literal dynamic import registers all named value exports of that server module. Use named exports for server functions. Explicit type-only imports and re-exports register nothing. Keep authorization inside each served procedure.

## How it works

Upon a page request for `/x` in dev:
1. The `x.html.mjs` (or `x/index.html.mjs`, `...js/jsx/ts/tsx`) file is imported
2. The default export is called and `await`ed
3. The returned string is exposed to vite as if it were from `x.html` (or `x/index.html`)

At build time, all `x.html.mjs` files are automatically included as entry points (as if they were `x.html`)

If this is `index.html.mjs`:
```javascript
export default async () =>
`<!doctype html>
<html>
  <head>
    ...
  </head>

  <body>
    ...
  </body>
</html>
`
```

Vite sees this as if `index.html` existed and contained:
```html
<!doctype html>
<html>
  <head>
    ...
  </head>

  <body>
    ...
  </body>
</html>
```

During dev, vite will automatically and quickly reload the page as `index.html.mjs` and its imports are edited.

## JSX/TSX

This plugin automatically includes jsx support for bruh, meaning that you can freely write jsx content in both
render files (`x.html.jsx`) and hydrate files (`x.jsx`, what vite typically handles).
