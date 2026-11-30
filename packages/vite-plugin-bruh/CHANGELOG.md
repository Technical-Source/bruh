# vite-plugin-bruh

## 2.0.0-beta.2

### Patch Changes

- 8430722: Use Vite 8, write release manifests into built pages, and wire server functions
  
  - Vite 8 is required. JSX goes through Oxc, and pages are Rolldown's inputs
  - `bruh({ manifest: { release } })`, or `bruhManifest()` alone, makes each built page's head its release manifest, as `bruh/sw/manifest` reads it
  - `bruh({ rpc: { base } })`, or `bruhRPC()` alone, makes a server module's imports (`*.server.mts`) in the page calls to its functions through `bruh/rpc`. `virtual:bruh/rpc` gives the server the functions the app's other modules import from server modules, to `serve`, so one nothing imports isn't served (types in `vite-plugin-bruh/virtual`). Imports are followed as Vite resolves them, through `resolve.alias` and package.json `imports` too, MDX pages' included, and in dev it's made again once what's imported changes
  - The dev server finds pages by path alone, so a URL with a query string renders its page instead of 404ing
  - A site whose root is reached through a symlink builds
  - The package lists its `files`, so the git-ignored `dist/` is published

## 2.0.0-beta.1

### Patch Changes

- v2 beta 0
