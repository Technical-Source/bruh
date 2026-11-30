import { r, type Write } from "../../reactive/index.mts"
import { attempt, unique } from "../../utils/index.mts"
import { currentUrl } from "../../utils/browser.mts"

export type InputLocale = Intl.UnicodeBCP47LocaleIdentifier | Intl.Locale | null | undefined

export const parseLocale = (locale: InputLocale) => {
  if (locale)
    return attempt(() => new Intl.Locale(locale))
}

export const parseLocales = (locales: ReadonlyArray<InputLocale> | InputLocale) => {
  if (Array.isArray(locales))
    return unique(
      locales.map(parseLocale).filter((locale): locale is Intl.Locale => !!locale),
      locale => locale + ""
    )

  const parsed = parseLocale(locales as InputLocale)
  if (parsed)
    return [parsed]

  return []
}

export const parseRegion = (region?: string | null) => {
  if (region)
    return attempt(() => new Intl.Locale("xx", { region }).region)
}

export const inferRegion = (locale: InputLocale) =>
  parseLocale(locale)?.maximize().region

// https://raw.githubusercontent.com/unicode-org/cldr/main/common/properties/scriptMetadata.txt
// document.body.textContent.split("\n")
//   .map(line => line.trim())
//   .filter(line => line && !line.startsWith("#"))
//   .reduce((scripts, line) => {
//     const columns = line.split(";")
//       .map(column => column.trim())
//     const script = columns[0]
//     const rtl = columns[6]
//     if (rtl === "YES")
//       scripts.push(script)
//     return scripts
//   }, [])
const rtlScripts = new Set([
  "Arab", "Hebr", "Thaa", "Adlm", "Armi", "Avst", "Chrs",
  "Cprt", "Elym", "Hatr", "Hung", "Khar", "Lydi", "Mand",
  "Mani", "Mend", "Merc", "Mero", "Narb", "Nbat", "Nkoo",
  "Orkh", "Ougr", "Palm", "Phli", "Phlp", "Phnx", "Prti",
  "Rohg", "Samr", "Sarb", "Sogd", "Sogo", "Syrc", "Yezi"
])
export const inferDirection = (locale: InputLocale) => {
  const parsed = parseLocale(locale)
  if (!parsed)
    return parsed

  const textInfo: { direction: "ltr" | "rtl" } | undefined = (parsed as any).getTextInfo?.() ?? (parsed as any).textInfo
  if (textInfo?.direction)
    return textInfo.direction

  const { script } = parsed.maximize()
  if (script)
    return rtlScripts.has(script)
      ? "rtl"
      : "ltr"
}

export const languageDisplayName = (displayNames: Intl.DisplayNames, language: InputLocale) => {
  const parsed = parseLocale(language)
  if (!parsed)
    return language + ""

  for (const code of [parsed + "", parsed.baseName, parsed.language]) {
    const display = attempt(() => displayNames.of(code))
    if (display && display !== code)
      return display
  }

  return parsed + ""
}

// Returns an array of progressively generalized locales
// Based on https://tc39.es/ecma402/#sec-bestavailablelocale (RFC 4647, section 3.4)
export const generalizedLocales = (locale: InputLocale) => {
  const result = []

  let generalized = locale + ""
  do {
    result.push(generalized)

    let lastDashIndex = generalized.lastIndexOf("-")
    if (lastDashIndex === -1)
      break

    if (lastDashIndex >= 2 && generalized[lastDashIndex - 2] === "-")
      lastDashIndex -= 2

    generalized = generalized.slice(0, lastDashIndex)
  } while (true)

  return parseLocales(result)
}

export const bestAvailableLocales = (available: ReadonlyArray<InputLocale>, preferred: ReadonlyArray<InputLocale>) => {
  const canonicalAvailable = parseLocales(available).map(locale => locale + "")
  const generalizedAvailable = new Map<string, string>()
  for (const full of canonicalAvailable) {
    const canonicalGeneralized = generalizedLocales(full).map(locale => locale + "")
    for (const generalized of canonicalGeneralized) {
      if (!generalizedAvailable.has(generalized) || generalized === full)
        generalizedAvailable.set(generalized, full)
    }
  }

  const canonicalPreferred = parseLocales(preferred).map(locale => locale + "")
  const generalizedPreferred = new Set<string>()
  for (const full of canonicalPreferred) {
    const canonicalGeneralized = generalizedLocales(full).map(locale => locale + "")
    for (const generalized of canonicalGeneralized) {
      // last write wins set
      if (generalizedPreferred.has(generalized))
        generalizedPreferred.delete(generalized)

      generalizedPreferred.add(generalized)
    }
  }

  const matches = new Set([...generalizedPreferred].map(gp => generalizedAvailable.get(gp)!))
  const alsoAvailable = canonicalAvailable.filter(other => !matches.has(other))

  return {
    matches: parseLocales([...matches]),
    alsoAvailable: parseLocales(alsoAvailable)
  }
}

export const browserLanguages = r() as Write<ReadonlyArray<Intl.Locale>>
const reflectLanguages = () => {
  browserLanguages.value = parseLocales(navigator.languages)
}
reflectLanguages()
addEventListener("languagechange", reflectLanguages)

export const languagePickerLanguages = r() as Write<ReadonlyArray<Intl.Locale>>
const reflectLanguagePickerLanguages = () => {
  languagePickerLanguages.value = parseLocales(
    attempt(() =>
      JSON.parse(
        localStorage.getItem("bruh-language-picker-languages") as any
      )
    )
  )
}
reflectLanguagePickerLanguages()
addEventListener("storage", reflectLanguagePickerLanguages) // only accounts for changes on different windows

// A navigation changes the URL, but seldom what it says of locales, and every formatter is rebuilt when these
// change, so each changes only when what it lists does
const isSameLocales = (a: ReadonlyArray<Intl.Locale>, b: ReadonlyArray<Intl.Locale>) =>
  a.length === b.length && a.every((locale, i) => locale.toString() === b[i].toString())
const isSameRegions = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((region, i) => region === b[i])

const urlLocales = r(() => parseLocales(currentUrl.value.searchParams.getAll("locale")), { isEqual: isSameLocales })
const urlLanguages = r(() => parseLocales(currentUrl.value.searchParams.getAll("language")), { isEqual: isSameLocales })
const urlRegions = r(() => {
  const regions = new Set<string>()

  for (const region of currentUrl.value.searchParams.getAll("region")) {
    const parsed = parseRegion(region)
    if (parsed)
      regions.add(parsed)
  }

  return [...regions]
}, { isEqual: isSameRegions })

export const userLanguages = r((): ReadonlyArray<Intl.Locale> => [
  ...urlLanguages.value,
  ...urlLocales.value,
  ...languagePickerLanguages.value,
  ...browserLanguages.value
], { isEqual: isSameLocales })

export const userRegions = r(() => {
  const regions = new Set<string>(urlRegions.value)
  const guessedRegions = new Set<string>()

  const locales = [
    ...urlLocales.value,
    ...urlLanguages.value,
    ...languagePickerLanguages.value,
    ...browserLanguages.value
  ]

  for (const locale of locales) {
    if (locale.region)
      regions.add(locale.region)
    else
      guessedRegions.add(locale.maximize().region!)
  }

  return unique([...regions, ...guessedRegions]) as ReadonlyArray<string>
}, { isEqual: isSameRegions })


const segment = (content: string, locales: Intl.LocalesArgument, options: Intl.SegmenterOptions) =>
  [...new Intl.Segmenter(locales, options).segment(content)]

export const segmentTree = (locales: Intl.LocalesArgument, content: string) =>
  segment(content, locales, { granularity: "sentence" }).map(sentence =>
    ({
      type: "sentence",
      content: segment(sentence.segment, locales, { granularity: "word" }).map(word => {
        const graphemes =
          segment(word.segment, locales, { granularity: "grapheme" }).map(grapheme =>
            ({
              type: "grapheme",
              content: grapheme.segment
            } as const)
          )
        return word.isWordLike
            ? {
              type: "word",
              content: graphemes
            } as const
            : graphemes
      })
    } as const)
  )
