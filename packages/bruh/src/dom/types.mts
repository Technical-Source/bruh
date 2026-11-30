import type { PropertiesHyphen as Styles } from "csstype"
import type {
  ElementType,

  HTMLTag,
  SVGTag,
  MathMLTag,

  Namespace,
  NamespaceForTag,
  HTMLNamespace,
  SVGNamespace,
  MathMLNamespace,

  ElementToEventMap,
  ElementToAttributes
} from "html-info"
import type { Read } from "../reactive/index.mts"

export type MaybePromise<T> = T | Promise<T>

export type LikelyAsString =
  string |
  number | bigint

/** Like `LikelyAsBoolean`, but `true` is treated as a missing value */
export type LikelyAsAbsent =
  null | undefined |
  // showSomething && something
  // hideSomething || something
  boolean

/** Like `LikelyAsAbsent`, but `true` is not treated as a missing value */
export type LikelyAsBoolean =
  boolean |
  // treated as false in this case
  null | undefined

/**
 * Attribute names where `true` (an empty value) means on, beyond boolean attributes like `disabled`:
 * flags like `data-open`, `hidden` (where `"until-found"` is the other state), and `popover` (where it's `"auto"`)
 */
export type PresenceAttribute =
  | `data-${string}`
  | "hidden"
  | "popover"

/**
 * An attribute's value, where `false`, `null`, and `undefined` leave it out (like `isShown && "Title"`)
 * and `true` adds it empty, only where that means on.
 * So `aria-expanded={isOpen}` is an error, as it would be empty or left out rather than `"true"` or `"false"`
 */
export type AttributeValue<AttributeMap, Attribute extends keyof AttributeMap> =
  | AttributeMap[Attribute]
  | false | null | undefined
  | (Attribute extends PresenceAttribute ? true : never)

//#region Props shared by the browser and the server

/**
 * The browser and the server share these prop types, where a value can come later:
 * as a reactive value in the browser, which keeps the element up to date, and as a promise on the server, which is streamed
 */
export type Mode = "browser" | "server"

export type Deferred<M extends Mode, T> =
  M extends "browser"
    ? Read<T>
    : Promise<T>

export type MaybeDeferred<M extends Mode, T> = T | Deferred<M, T>

export type StylesToApply<M extends Mode> = {
  [Property in keyof Styles]: MaybeDeferred<M, Styles[Property] | LikelyAsAbsent>
} & {
  // Custom properties, which no list of properties has
  [property: `--${string}`]: MaybeDeferred<M, string | number | LikelyAsAbsent>
}

export type ClassesToApply<M extends Mode> = {
  [className: string]: MaybeDeferred<M, LikelyAsBoolean>
}

type AttributeValues<M extends Mode, Attributes> = Attributes extends unknown ? {
  [Attribute in keyof Attributes]?: MaybeDeferred<M, AttributeValue<Attributes, Attribute>>
} : never

export type AttributesToApply<
  M    extends Mode,
  Name extends string,
  NS   extends Namespace = HTMLNamespace
> = AttributeValues<M, ElementToAttributes<Name, NS>>

// A listener is a function in the browser (with its element as the event's `currentTarget`), and the attribute's text on the server
type ListenerProps<M extends Mode, EventMap, Target> = {
  [E in ((keyof EventMap) & string) as `on${E}`]?:
    M extends "browser"
      ? (event: EventMap[E] & { currentTarget: Target }) => void
      : string
}

type AttributeProp<M extends Mode, AttributeMap, Attribute extends keyof AttributeMap> =
  | MaybeDeferred<M, AttributeValue<AttributeMap, Attribute>>
  | ( Attribute extends "style"
      ? StylesToApply<M>
    : Attribute extends "class"
      ? ClassesToApply<M>
    : never
  )

// Distributes over `<input>`'s attributes, where a `type` keyword stays literal to limit the others to the ones that apply to it.
// A deferred `type` can't be narrowed, so it goes with the one without a `type`, which allows them all.
// Other elements' `type`, like `<button>`'s, is like any other attribute
type AttributeMapToProps<M extends Mode, Name extends string, AttributeMap> = AttributeMap extends unknown ? {
  [Attribute in keyof AttributeMap]?:
    [Name, Attribute] extends ["input", "type"]
      ? [AttributeMap[Attribute]] extends [undefined]
        ? Deferred<M, string | false | null | undefined>
        : AttributeMap[Attribute]
      : AttributeProp<M, AttributeMap, Attribute>
} : never

export interface BruhOptions<
  Target extends Element = Element,
  NS     extends string  = Namespace
> {
  /** The element's namespace, for a name shared with another vocabulary, like SVG's `a` */
  namespace?: NS
  /** Called with the element once it has its children, attributes, and listeners (and ignored when rendering to HTML) */
  ref?: (element: Target) => void
}

export type BruhProps<
  M      extends Mode,
  Child,
  Name   extends string,
  NS     extends string  = HTMLNamespace,
  Target extends Element = ElementType<Name, NS>
>
  = {
    bruh?: BruhOptions<Target, NS>
    children?: Child
  }
  & ListenerProps<M, ElementToEventMap<Name, NS>, Target>
  & AttributeMapToProps<M, Name, ElementToAttributes<Name, NS>>

// Any element of a name, like `HTMLAnchorElement | SVGAElement` for `a`.
// TypeScript can't tell which one it is by `bruh.namespace`, so its listeners and ref take any of them
type TagElement<Name extends string>
  = ElementType<Name,
    | (Name extends   HTMLTag ?   HTMLNamespace : never)
    | (Name extends    SVGTag ?    SVGNamespace : never)
    | (Name extends MathMLTag ? MathMLNamespace : never)
  >

// A name shared with another vocabulary, like SVG's `a`, is that element when given its namespace
type ExplicitlyNamespacedBruhProps<
  M     extends Mode,
  Child,
  Name  extends string,
  NS    extends Namespace,
  Tag   extends string
>
  = Name extends Tag
    ? NS extends NamespaceForTag<Name>
      ? never
      : BruhProps<M, Child, Name, NS, TagElement<Name>> & { bruh: { namespace: NS } }
    : never

// Each name is the element of its own namespace (HTML first, then SVG, then MathML)
export type TagToBruhProps<M extends Mode, Child> = {
  [Name in HTMLTag | SVGTag | MathMLTag]:
    | BruhProps<M, Child, Name, NamespaceForTag<Name>, TagElement<Name>>
    | ExplicitlyNamespacedBruhProps<M, Child, Name,    SVGNamespace,    SVGTag>
    | ExplicitlyNamespacedBruhProps<M, Child, Name, MathMLNamespace, MathMLTag>
}

//#endregion
