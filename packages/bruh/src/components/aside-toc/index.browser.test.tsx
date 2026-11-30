/** @jsxImportSource bruh/browser */
import { expect } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { flush, Scope, runIn } from "../../reactive/index.mts"
import "./index.tsx"

test.prop([fc.array(fc.shuffledSubarray([0, 1, 2, 3]), { minLength: 1, maxLength: 15 })])(
  "retains rows across heading edits and scrolling, in heading order",
  lists => {
    const scope = new Scope()
    const headings = [0, 1, 2, 3].map(id => <h2 id={`toc-${id}`}>{id}</h2>)
    const toc = runIn(scope, () => document.createElement("bruh-aside-toc"))
    document.body.append(...headings, toc)
    let previous = new Map<string, Element>()
    let previousList: Element | null = null
    try {
      for (const ids of lists) {
        toc.setAttribute("headings", ids.map(id => `toc-${id}`).join(" "))
        flush()
        const list = toc.querySelector("ol")
        if (ids.length && previous.size) expect(list).toBe(previousList)
        expect(!!list).toBe(ids.length > 0)
        const rows = [...toc.querySelectorAll("li")]
        expect(rows.map(row => row.textContent)).toEqual(ids.map(String))
        for (const row of rows)
          if (previous.has(row.textContent!)) expect(row).toBe(previous.get(row.textContent!))
        dispatchEvent(new Event("scroll"))
        flush()
        expect([...toc.querySelectorAll("li")]).toEqual(rows)
        previous = new Map(rows.map(row => [row.textContent!, row]))
        previousList = list
      }
    }
    finally {
      scope.dispose()
      toc.remove()
      headings.forEach(heading => heading.remove())
    }
  }
)
