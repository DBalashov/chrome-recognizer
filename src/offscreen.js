// Offscreen document: captures the Meet tab's audio (= remote participants),
// splits it into utterances with a simple energy VAD and sends them to the
// Whisper worker. Results are relayed to the background → content script.

const SR = 16000;
const CHUNK_MS = 100;
const SILENCE_END_MS = 500; // pause that ends an utterance
const MAX_UTTERANCE_MS = 10000; // force a cut for long monologues
const PARTIAL_EVERY_CHUNKS = 12; // re-transcribe the growing utterance every ~1.2 s
const MIN_VOICED_MS = 400; // ignore clicks/blips shorter than this
const PREROLL_CHUNKS = 3; // keep 300 ms before speech onset
const MAX_QUEUE = 6;

let audioCtx = null;
let stream = null;
let worker = null;
let lang = "it";

// --- utterance segmenter state ---
let noiseFloor = 0.003;
let preroll = [];
let utter = []; // chunks of current utterance
let voicedChunks = 0;
let silentChunks = 0;
let inSpeech = false;
let utterId = 0; // id of the current utterance (lines in the overlay are keyed by it)
let chunksSincePartial = 0;

// --- worker queue ---
let busy = false;
let modelReady = false;
const queue = [];

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});
const status = (text, level = "info") => send({ type: "status", text, level });

function ensureWorker() {
  if (worker) return;
  worker = new Worker("whisper-worker.js", { type: "module" });
  worker.onmessage = ({ data }) => {
    switch (data.type) {
      case "progress":
        send({ type: "progress", pct: data.pct, file: data.file });
        break;
      case "ready":
        modelReady = true;
        status(`Модель готова (${data.model}, ${data.device}). Слушаю…`, "ok");
        pump();
        break;
      case "result":
        busy = false;
        emitCaption(data.text, data.id, data.kind === "final");
        pump();
        break;
      case "error":
        busy = false;
        status("Ошибка распознавания: " + data.message, "error");
        pump();
        break;
    }
  };
  status("Загружаю модель Whisper (первый запуск — несколько минут, дальше из кэша)…");
  worker.postMessage({ type: "init" });
}

function pump() {
  if (busy || !modelReady || !queue.length) return;
  const job = queue.shift();
  busy = true;
  worker.postMessage(
    { type: "transcribe", audio: job.audio, id: job.id, kind: job.kind, lang },
    [job.audio.buffer]
  );
}

const HALLUCINATIONS = [
  /продолжение следует/i,
  /субтитры (сделал|создал|подогнал)/i,
  /редактор субтитров/i,
  /спасибо за (просмотр|внимание)\.?$/i,
  /thanks for watching/i,
  /subtitles by/i,
  /amara\.org/i,
];
function isJunk(text) {
  if (!text) return true;
  if (/^[\s.,!?\-–—…\[\]()♪*]*$/.test(text)) return true;
  if (HALLUCINATIONS.some((r) => r.test(text))) return true;
  // degenerate repetition loops ("да да да да да да ...")
  const words = text.toLowerCase().split(/\s+/);
  return words.length > 8 && new Set(words).size / words.length < 0.25;
}

// Partial = interim text for the utterance still being spoken; final = settled text.
// A final with empty text tells the overlay to drop the interim line.
function emitCaption(raw, id, final) {
  const text = (raw || "").trim();
  if (isJunk(text)) {
    if (final) send({ type: "caption", id, final: true, text: "" });
    return;
  }
  send({ type: "caption", id, final, text });
}

function joinAudio(chunks) {
  const audio = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    audio.set(c, o);
    o += c.length;
  }
  return audio;
}

function flushUtterance() {
  const id = utterId;
  const voicedMs = voicedChunks * CHUNK_MS;
  const chunks = utter;
  utter = [];
  voicedChunks = 0;
  silentChunks = 0;
  chunksSincePartial = 0;
  inSpeech = false;
  if (voicedMs < MIN_VOICED_MS) {
    send({ type: "caption", id, final: true, text: "" }); // remove any interim line
    return;
  }

  // a final supersedes queued interim jobs
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].kind === "partial") queue.splice(i, 1);
  if (queue.length >= MAX_QUEUE) {
    queue.shift();
    status("Распознавание не успевает за речью — часть фраз пропущена.", "warn");
  }
  queue.push({ audio: joinAudio(chunks), id, kind: "final" });
  pump();
}

function maybePartial() {
  // only when the model is idle, so interim work never delays a final
  if (busy || !modelReady || queue.length || voicedChunks * CHUNK_MS < MIN_VOICED_MS) return;
  queue.push({ audio: joinAudio(utter), id: utterId, kind: "partial" });
  pump();
}

function onChunk(chunk) {
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
  const rms = Math.sqrt(sum / chunk.length);

  const threshold = Math.max(0.01, noiseFloor * 3);
  const voiced = rms > threshold;

  if (!inSpeech) {
    if (voiced) {
      inSpeech = true;
      utterId++;
      chunksSincePartial = 0;
      utter = [...preroll, chunk];
      preroll = [];
      voicedChunks = 1;
      silentChunks = 0;
    } else {
      // track background noise only while idle
      noiseFloor = noiseFloor * 0.95 + rms * 0.05;
      preroll.push(chunk);
      if (preroll.length > PREROLL_CHUNKS) preroll.shift();
    }
    return;
  }

  utter.push(chunk);
  if (voiced) {
    voicedChunks++;
    silentChunks = 0;
  } else {
    silentChunks++;
  }
  if (silentChunks * CHUNK_MS >= SILENCE_END_MS || utter.length * CHUNK_MS >= MAX_UTTERANCE_MS) {
    flushUtterance();
  } else if (voiced && ++chunksSincePartial >= PARTIAL_EVERY_CHUNKS) {
    chunksSincePartial = 0;
    maybePartial();
  }
}

async function start(streamId) {
  await stop();
  ensureWorker();

  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
    video: false,
  });

  audioCtx = new AudioContext({ sampleRate: SR });
  await audioCtx.audioWorklet.addModule("pcm-processor.js");
  const src = audioCtx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(audioCtx, "pcm-processor");
  node.port.onmessage = (e) => onChunk(e.data);

  // Tab capture mutes the tab for the user — route audio back to the speakers.
  src.connect(audioCtx.destination);
  // Worklet must be part of the graph to run; mute its (empty) output.
  const mute = audioCtx.createGain();
  mute.gain.value = 0;
  src.connect(node);
  node.connect(mute).connect(audioCtx.destination);
}

async function stop() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  if (audioCtx) await audioCtx.close().catch(() => {});
  audioCtx = null;
  preroll = [];
  utter = [];
  queue.length = 0;
  voicedChunks = silentChunks = 0;
  inSpeech = false;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== "offscreen") return;
  if (msg.type === "start") {
    lang = msg.lang || "it";
    start(msg.streamId).catch((e) => status("Не удалось захватить звук: " + (e.message || e), "error"));
  } else if (msg.type === "stop") {
    stop();
  } else if (msg.type === "set-lang") {
    lang = msg.lang || "it";
  }
});
