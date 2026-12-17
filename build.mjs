import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync, readdirSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

await build({
  entryPoints: {
    background: "src/background.js",
    content: "src/content.js",
    offscreen: "src/offscreen.js",
    "whisper-worker": "src/whisper-worker.js",
    "pcm-processor": "src/pcm-processor.js",
  },
  outdir: "dist",
  bundle: true,
  format: "esm",
  target: "chrome116",
  minify: false,
  sourcemap: false,
  logLevel: "info",
});

// Static files
cpSync("manifest.json", "dist/manifest.json");
cpSync("src/offscreen.html", "dist/offscreen.html");
cpSync("icons", "dist/icons", { recursive: true });

// onnxruntime-web wasm runtime must be shipped locally (MV3 forbids remote code)
const ortDir = "node_modules/onnxruntime-web/dist";
mkdirSync("dist/ort", { recursive: true });
for (const f of readdirSync(ortDir)) {
  if (/^ort-wasm-simd-threaded(\.jsep)?\.(wasm|mjs)$/.test(f)) {
    cpSync(`${ortDir}/${f}`, `dist/ort/${f}`);
  }
}
console.log("Built to dist/. Load it via chrome://extensions → Load unpacked.");
