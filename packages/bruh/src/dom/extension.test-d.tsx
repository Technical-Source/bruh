/** @jsxImportSource bruh/browser */
import { describe, test, expectTypeOf } from "vitest"
import { r } from "../reactive/index.mts"

class HTMLMyCardElement extends HTMLElement {}

declare global {
  interface HTMLElementTagNameMap {
    "my-card": HTMLMyCardElement
  }
}

declare module "html-info" {
  interface HTMLTagToAttributes {
    "my-card": { side?: "front" | "back", type?: "flat" | "raised" },
    // Without a class, it's an `HTMLElement`
    "my-badge": { tone?: "info" | "warn" },
    a: { "x-track"?: string }
  }

  interface HTMLTagToEventMap {
    "my-card": { flip: CustomEvent<{ side: "front" | "back" }> }
  }

  interface HTMLGlobalAttributes {
    hxboost?: "true" | "false"
  }

  interface GlobalAttributes {
    testid?: string
  }

  interface GlobalAriaAttributes {
    "aria-actions"?: string
  }
}

describe("html-info's extensions reach JSX", () => {
  test("A custom element's attributes, events and reactive values", () => {
    const card =
      <my-card
        side={r<"front" | "back">("front")}
        type={r<"flat" | "raised">("flat")}
        onflip={event => expectTypeOf(event.detail.side).toEqualTypeOf<"front" | "back">()}
        bruh={{ ref: element => expectTypeOf(element).toEqualTypeOf<HTMLMyCardElement>() }}
      />
    const badge = <my-badge tone="warn" bruh={{ ref: element => expectTypeOf(element).toEqualTypeOf<HTMLElement>() }} />
    // @ts-expect-error Not a side
    const flipped = <my-card side="top" />
  })

  test("A standard tag's added attribute", () => {
    const link = <a href="/" x-track="nav" />
    // @ts-expect-error Not a string
    const numbered = <a x-track={1} />
  })

  test("Global attributes, in the namespaces they're for", () => {
    const div = <div hxboost="true" testid="div" aria-actions="menu" />
    const path = <path d="M 0 0" testid="path" aria-actions="menu" />
    const math = <math testid="math"><mi>x</mi></math>
    // @ts-expect-error HTML's global attributes aren't SVG's
    const boosted = <path hxboost="true" />
  })

  test("Undeclared names with a hyphen aren't checked, as in any JSX", () => {
    const path = <path hx-get="/" />
  })
})
