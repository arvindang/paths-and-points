declare module "fontkit" {
  export function create(buffer: Uint8Array, postscriptName?: string): unknown;
}
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
declare module "paper/dist/paper-core.min.js" {
  const paper: unknown;
  export default paper;
}
