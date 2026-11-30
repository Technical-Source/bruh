---
"vite-plugin-bruh": patch
---

Use Vite 8, and find pages by path alone in the dev server

- Vite 8 is required. JSX goes through Oxc, and pages are Rolldown's inputs
- The dev server finds pages by path alone, so a URL with a query string renders its page instead of 404ing
- A site whose root is reached through a symlink builds
- The package lists its `files`, so the git-ignored `dist/` is published
