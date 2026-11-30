/** Every page of the site, in the order the aside lists them */
export const sections: { name: string, pages: { href: string, title: string }[] }[] = [
  {
    name:  "Start",
    pages: [
      { href: "/", title: "What bruh is" }
    ]
  },
  {
    name:  "Core",
    pages: [
      { href: "/reactive/", title: "Reactive values" },
      { href: "/dom/browser", title: "JSX in the browser" },
      { href: "/dom/server", title: "JSX on the server" },
      { href: "/vite/", title: "The Vite plugin" }
    ]
  },
  {
    name:  "Layers",
    pages: [
      { href: "/time/", title: "bruh/time" },
      { href: "/json/", title: "bruh/json" },
      { href: "/kept/", title: "bruh/kept" },
      { href: "/replica/", title: "bruh/replica" },
      { href: "/merge/", title: "bruh/merge" },
      { href: "/propose/", title: "bruh/propose" },
      { href: "/automerge/", title: "Automerge as a policy" },
      { href: "/rpc/", title: "bruh/rpc" },
      { href: "/socket/", title: "bruh/socket" },
      { href: "/sw/", title: "bruh/sw" },
      { href: "/polyfills/", title: "Polyfills" }
    ]
  },
  {
    name:  "Components",
    pages: [
      { href: "/components/", title: "Custom elements" },
      { href: "/components/aside-toc", title: "<bruh-aside-toc>" },
      { href: "/components/intl/", title: "Intl elements" }
    ]
  }
]
