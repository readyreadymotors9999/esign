import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
// PDF.js fetches fonts/CMaps and image decoders separately at runtime.
// Serve the exact dependency version in development and include it in Pages builds.
const require = createRequire(import.meta.url);
const pdfRoot = dirname(require.resolve("pdfjs-dist/package.json"));
const { version } = JSON.parse(readFileSync(resolve(pdfRoot, "package.json"), "utf8"));
const assets = resolve("public", "pdfjs", version);
mkdirSync(assets, { recursive: true });
for (const folder of ["cmaps", "standard_fonts", "wasm"])
  cpSync(resolve(pdfRoot, folder), resolve(assets, folder), { recursive: true });
export default defineConfig({
  plugins: [react()],
  base: process.env.BASE_PATH || "./",
});
