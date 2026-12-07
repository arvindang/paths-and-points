declare module "opentype.js" {
  export function parse(buffer: ArrayBuffer): unknown;
}
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
declare module "paper/dist/paper-core.min.js" {
  const paper: unknown;
  export default paper;
}
