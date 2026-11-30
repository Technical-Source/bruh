/** @jsxImportSource bruh/browser */
import { bruhChildrenToNodes } from "bruh/browser"
import { r } from "../../reactive/index.mts"
import { attempt } from "../../utils/index.mts"
import { spaceSeparated } from "../utils.mts"
import { BruhCustomElementBase } from "../custom-elements.mts"
import { inferDirection, parseLocales, userLanguages } from "./utils.mts"

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** The units a time is said in, largest first, each with how long one is on average */
const UNITS: [unit: Intl.RelativeTimeFormatUnit, ms: number][] = [
  ["year", 365.2425 * DAY],
  ["month", 365.2425 / 12 * DAY],
  ["week", 7 * DAY],
  ["day", DAY],
  ["hour", HOUR],
  ["minute", MINUTE],
  ["second", SECOND]
]

/**
 * How far a date is from now, in the largest unit it's at least one of (seconds below a second), rounded to a
 * whole number of it: negative for the past. A unit is a mean length, so "in 1 month" means about 30 days, not the
 * same date next month
 */
export const relativeTimeOf = (date: Date | number, now: Date | number) => {
  const difference = +date - +now
  const [unit, ms] = UNITS.find(([, ms]) => Math.abs(difference) >= ms) ?? UNITS.at(-1)!
  // Rounded away from 0.5 the same way on either side of now, and never -0
  return { value: Math.sign(difference) * Math.round(Math.abs(difference) / ms) || 0, unit }
}

/** A date as an attribute gives it: ISO 8601, or epoch ms. Its own, as importing date-time's would define that element too */
const parseDate = (unparsed?: string | null) => {
  if (unparsed == undefined || unparsed === "")
    return
  const date = new Date(/^-?\d+$/.test(unparsed) ? Number(unparsed) : unparsed)
  return isFinite(+date) ? date : unparsed
}

type BruhRelativeTimeAttributes = {
  "date"?: Date | string,
  "now"?: Date | string,
  "locales"?: ReadonlyArray<Intl.UnicodeBCP47LocaleIdentifier>,
  "locale-matcher"?: Intl.RelativeTimeFormatOptions["localeMatcher"],
  "numeric"?: Intl.RelativeTimeFormatOptions["numeric"],
  "format-style"?: Intl.RelativeTimeFormatOptions["style"]
}

/**
 * A date as how long ago it was or how soon it will be, like "3 minutes ago" or "tomorrow" (with numeric="auto").
 * It keeps no clock of its own: it's as of `now`, or of when it renders, so a page that wants it to move on gives
 * it a `now` that does, like a sampled clock from bruh/time
 */
export class BruhRelativeTime extends BruhCustomElementBase<BruhRelativeTimeAttributes> {
  static observedAttributes = ["date", "now", "locales", "locale-matcher", "numeric", "format-style"]

  static bruh = {
    parseAttributes: {
      date: parseDate,
      now: parseDate,
      locales: spaceSeparated
    }
  }

  #formatted

  constructor() {
    super()
    const { attributes } = this.bruh

    const locales = r(() => parseLocales([...attributes.locales.value ?? [], ...userLanguages.value]))
    const formatter = r(() => {
      const options: Intl.RelativeTimeFormatOptions = {
        localeMatcher: attributes["locale-matcher"].value || undefined,
        numeric:       attributes.numeric.value || undefined,
        style:         attributes["format-style"].value || undefined
      }
      return attempt(() => new Intl.RelativeTimeFormat(locales.value, options)) ?? new Intl.RelativeTimeFormat(locales.value)
    })

    this.#formatted = r(() => {
      const value = attributes.date.value
      if (value === undefined)
        return
      if (typeof value === "string")
        return <time datetime={value}>{value}</time>

      const now = attributes.now.value
      const { value: amount, unit } = relativeTimeOf(value, now instanceof Date ? now : new Date())
      const { locale } = formatter.value.resolvedOptions()
      const parts = formatter.value.formatToParts(amount, unit).map(part =>
        <span class={`bruh-relative-time-part bruh-relative-time-part--${part.type}`}>{part.value}</span>
      )
      return (
        <bdi lang={locale} dir={inferDirection(locale)}>
          <time datetime={value.toISOString()}>{parts}</time>
        </bdi>
      )
    })
  }

  mountedCallback() {
    this.replaceChildren(...bruhChildrenToNodes(this.#formatted))
  }
}

customElements.define("bruh-relative-time", BruhRelativeTime)

declare global {
  interface HTMLElementTagNameMap {
    "bruh-relative-time": BruhRelativeTime
  }
}
declare module "html-info" {
  interface HTMLTagToAttributes {
    "bruh-relative-time": {
      /** The date to say, as an ISO 8601 string or epoch ms */
      "date": string
      /** What it's relative to, the same way: when it renders, if none */
      "now"?: string
      /**
       * Space separated list of locales
       */
      "locales"?: string,
      "locale-matcher"?: Intl.RelativeTimeFormatOptions["localeMatcher"],
      "numeric"?: Intl.RelativeTimeFormatOptions["numeric"],
      "format-style"?: Intl.RelativeTimeFormatOptions["style"]
    }
  }
}
