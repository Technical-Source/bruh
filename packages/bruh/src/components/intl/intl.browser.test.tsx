/** @jsxImportSource bruh/browser */
import { describe, expect, afterEach } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { flush } from "../../reactive/index.mts"
import "./plural.tsx"
import "./list.tsx"
import "./number.tsx"

afterEach(() => {
  flush()
  document.body.replaceChildren()
})

// The children a plural shows, after following its slots' fallbacks
const shown = (plural: HTMLElement) => {
  const outer = plural.shadowRoot!.querySelector("slot")!
  return outer.assignedNodes({ flatten: true }).map(node => node.textContent).join("")
}

describe("<bruh-plural>", () => {
  test.prop([
    fc.constantFrom("en", "ru", "ar", "pl", "cy", "ja"),
    fc.nat({ max: 200 })
  ])("shows its category's child, or else the other child", (locale, number) => {
    const plural =
      <bruh-plural locales={locale} number={`${number}`}>
        <span slot="one">one</span>
        <span slot="other">other</span>
      </bruh-plural> as HTMLElement
    document.body.append(plural)
    flush()

    const category = new Intl.PluralRules(locale).select(number)
    expect(shown(plural)).toBe(category === "one" ? "one" : "other")
    plural.remove()
  })

  test("an exact number's child comes first", () => {
    const plural =
      <bruh-plural locales="en" number="0">
        <span slot="=0">none</span>
        <span slot="other">some</span>
      </bruh-plural> as HTMLElement
    document.body.append(plural)
    flush()
    expect(shown(plural)).toBe("none")

    plural.setAttribute("number", "2")
    flush()
    expect(shown(plural)).toBe("some")
  })

  test("a number set in the same tick as construction is shown", () => {
    const plural = document.createElement("bruh-plural")
    plural.setAttribute("locales", "en")
    plural.setAttribute("number", "1")
    plural.append(
      <span slot="one">one</span>,
      <span slot="other">other</span>
    )
    document.body.append(plural)
    flush()

    expect(shown(plural)).toBe("one")
  })
})

describe("<bruh-list>", () => {
  test("items given in the same tick as construction are listed", () => {
    const list =
      <bruh-list locales="en">
        <span>a</span>
        <span>b</span>
      </bruh-list> as HTMLElement
    document.body.append(list)
    flush()

    expect(list.shadowRoot!.textContent).toBe(" and ")
  })
})

describe("<bruh-number>", () => {
  test("formats a range by the parts of each end", () => {
    const number = <bruh-number locales="en" number="1" end-number="5" /> as HTMLElement
    document.body.append(number)
    flush()

    expect(number.textContent).toBe("1–5")
    expect(number.querySelectorAll(".bruh-number-source--startRange, .bruh-number-source--endRange").length).toBe(2)
  })
})
