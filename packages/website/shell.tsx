/** @jsxImportSource bruh/server */
import { type BruhChild, MetaDocument } from "bruh/server"

declare module "html-info" {
  interface HTMLGlobalAttributes {
    /** RDFa's, which Open Graph's meta tags name their property by */
    property?: string
  }
}

/** A whole page: its head, the site's header, and what's given as its main */
export default ({ title, description, children }: { title: string, description: string, children?: BruhChild }) =>
  new MetaDocument(
    <html lang="en-US" dir="ltr">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title === "bruh" ? title : `${title} · bruh`}</title>
        <meta name="description" content={description} />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="bruh" />
        <meta property="og:title" content={title} />
        <meta property="og:description" content={description} />
        <link rel="stylesheet" href="/shell.css" />
        <script type="module" src="/shell.mts" />
      </head>

      <body>
        <header>
          <nav>
            <a href="/" class="brand">bruh</a>
            {title !== "Not found" && <a class="pages-link" href="#pages">Pages</a>}
            <a href="/reactive/">Reactive</a>
            <a href="/dom/browser">JSX</a>
            <a href="/replica/">Replica</a>
            <a href="/rpc/">RPC</a>
            <a href="https://github.com/Technical-Source/bruh">GitHub</a>
          </nav>
        </header>

        <main>
          {children}
        </main>
      </body>
    </html>
  ).toStringPromise()
