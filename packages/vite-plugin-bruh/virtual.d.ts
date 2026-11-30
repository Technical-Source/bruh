// What `virtual:bruh/rpc` exports on the server (bruhRPC): add "vite-plugin-bruh/virtual" to a tsconfig's types
declare module "virtual:bruh/rpc" {
  /** The path server functions are served under */
  export const base: string
  /** The functions the app imports from server modules, by name, to serve as bruh/rpc's `serve(functions, { base })` */
  export const functions: Record<string, (...args: any[]) => unknown>
}
