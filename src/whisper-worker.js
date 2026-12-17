// Runs Whisper (transformers.js + onnxruntime-web) off the main thread.
import { pipeline, env } from "@huggingface/transformers";

env.allowLocalModels = false;
env.useBrowserCache = true; // weights are cached after the first download
env.backends.onnx.wasm.wasmPaths = new URL("ort/", self.location.href).href;
env.backends.onnx.wasm.numThreads = 1; // no cross-origin isolation in extension pages

const CONFIGS = {
  webgpu: {
    model: "onnx-community/whisper-small",
    options: { device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" } },
  },
  wasm: {
    model: "onnx-community/whisper-base",
    options: { device: "wasm", dtype: "q8" },
  },
};

let asr = null;

async function hasWebGPU() {
  try {
    return !!(navigator.gpu && (await navigator.gpu.requestAdapter()));
  } catch {
    return false;
  }
}

function progressCb(p) {
  if (p.status === "progress" && typeof p.progress === "number") {
    postMessage({ type: "progress", pct: Math.round(p.progress), file: p.file });
  }
}

async function load(kind) {
  const cfg = CONFIGS[kind];
  const p = await pipeline("automatic-speech-recognition", cfg.model, {
    ...cfg.options,
    progress_callback: progressCb,
  });
  // warm-up: compiles shaders / initializes sessions so the first real phrase isn't slow
  await p(new Float32Array(16000), { language: "en", task: "transcribe" });
  return { p, model: cfg.model.split("/")[1], device: kind };
}

async function init() {
  let loaded;
  if (await hasWebGPU()) {
    try {
      loaded = await load("webgpu");
    } catch (e) {
      console.warn("WebGPU init failed, falling back to wasm", e);
    }
  }
  loaded ??= await load("wasm");
  asr = loaded.p;
  postMessage({ type: "ready", model: loaded.model, device: loaded.device });
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      await init();
    } else if (data.type === "transcribe") {
      const opts = { task: "transcribe", return_timestamps: false };
      if (data.lang && data.lang !== "auto") opts.language = data.lang;
      const out = await asr(data.audio, opts);
      postMessage({ type: "result", text: out.text, id: data.id, kind: data.kind });
    }
  } catch (e) {
    postMessage({ type: "error", message: e?.message || String(e) });
  }
};
