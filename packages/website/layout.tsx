/** @jsxImportSource bruh/server */
import type { BruhChild } from "bruh/server"
import Shell from "./shell.tsx"
import { sections } from "./pages.mts"

/** A page of the docs: every page and this one's headings in the aside, and the page itself beside them */
export default ({ title, description, children }: { title: string, description: string, children?: BruhChild }) =>
  <Shell title={title} description={description}>
    <section class="docs">
      <aside id="pages" tabindex="-1">
        <nav aria-label="Pages">
          {sections.map(({ name, pages }) =>
            <>
              <h2>{name}</h2>
              <ul>
                {pages.map(({ href, title }) => <li><a href={href}>{title}</a></li>)}
              </ul>
            </>
          )}
        </nav>
        <bruh-aside-toc container="content" />
      </aside>
      <article id="content">
        {children}
      </article>
    </section>
  </Shell>
