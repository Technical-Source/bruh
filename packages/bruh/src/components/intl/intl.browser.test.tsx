/** @jsxImportSource bruh/browser */
import { describe, expect, afterEach } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { flush, watch } from "../../reactive/index.mts"
import { currentUrl } from "../../utils/browser.mts"
import { userLanguages, userRegions } from "./utils.mts"
import "./plural.tsx"
import "./list.tsx"
import "./number.tsx"
import { relativeTimeOf } from "./relative-time.tsx"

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

describe("the user's locales", () => {
  test("a navigation that says nothing new of locales reaches no formatter, and one that does reaches each once", () => {
    const seen = { languages: 0, regions: 0 }
    const stops = [
      watch(() => void (userLanguages.value, seen.languages++)),
      watch(() => void (userRegions.value, seen.regions++))
    ]
    flush()
    const start = { ...seen }
    const here = new URL(location.href)
    for (const path of ["/a/", "/a/b", "/c/?q=x"]) {
      currentUrl.value = new URL(path, here)
      flush()
    }
    expect(seen).toEqual(start)
    currentUrl.value = new URL("/c/?language=fr&region=CA", here)
    flush()
    expect(seen).toEqual({ languages: start.languages + 1, regions: start.regions + 1 })
    expect(userLanguages.peek()[0].language).toBe("fr")
    expect(userRegions.peek()[0]).toBe("CA")
    currentUrl.value = here
    flush()
    stops.forEach(stop => stop())
  })
})

describe("<bruh-relative-time>", () => {
  const MS = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 864e5 * 365.2425 / 12, year: 864e5 * 365.2425 }

  test.prop([fc.integer({ min: -3e11, max: 3e11 }), fc.integer({ min: 0, max: 2e12 })])(
    "says a time in the largest unit it's at least one of, rounded, before now as negative, and the same distance either side of now alike",
    (difference, now) => {
      const { value, unit } = relativeTimeOf(now + difference, now)
      const ms = MS[unit as keyof typeof MS]
      if (unit !== "second")
        expect(Math.abs(difference)).toBeGreaterThanOrEqual(ms)
      const larger = Object.values(MS).filter(size => size > ms)
      expect(larger.every(size => Math.abs(difference) < size)).toBe(true)
      expect(Math.abs(value - difference / ms)).toBeLessThanOrEqual(0.5)
      expect(Math.sign(value) === Math.sign(difference) || value === 0).toBe(true)
      expect(Object.is(value, -0)).toBe(false)
      expect(relativeTimeOf(now - difference, now)).toEqual({ value: -value || 0, unit })
    }
  )

  test("shows the date relative to the now it's given, which it follows, and to when it renders without one", () => {
    const now = Date.UTC(2026, 10, 5, 12)
    const element = <bruh-relative-time date={new Date(now - 3 * 6e4).toISOString()} now={String(now)} locales="en" /> as HTMLElement
    document.body.append(element)
    flush()
    expect(element.textContent).toBe("3 minutes ago")
    expect(element.querySelector("time")?.getAttribute("datetime")).toBe(new Date(now - 3 * 6e4).toISOString())
    element.setAttribute("now", String(now + 2 * 864e5))
    element.setAttribute("numeric", "auto")
    flush()
    expect(element.textContent).toBe("2 days ago")
    element.setAttribute("date", new Date(now + 3 * 864e5).toISOString())
    flush()
    expect(element.textContent).toBe("tomorrow")
    const live = <bruh-relative-time date={new Date(Date.now() + 2 * 36e5 + 1e3).toISOString()} locales="en" /> as HTMLElement
    document.body.append(live)
    flush()
    expect(live.textContent).toBe("in 2 hours")
  })
})
