---
"vite-plugin-bruh": patch
---

Find pages by path alone in the dev server, and publish dist/

- The dev server finds pages by path alone, so a URL with a query string renders its page instead of 404ing
- The package lists its `files`, so the git-ignored `dist/` is published
