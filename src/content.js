// Overlay injected into the current tab on demand: draggable two-column overlay
// (original | translation), one grid row per phrase so they line up exactly.
// Translation uses Chrome's built-in on-device Translator API.

// Re-injection (after navigation / extension reload): tear down the previous instance.
window.__mlcCleanup?.();

const MAX_LINES = 6;
const LINE_TTL_MS = 60_000;
const LANGS = { it: "Italiano", ru: "Русский", en: "English" };

let host = null;
let root = null;
let els = {};
let lines = []; // { text, src, t, row, trEl, tr }
let speechLang = "it";
let targetLang = "ru";
chrome.storage.local.get("tlang").then(({ tlang }) => {
  if (LANGS[tlang]) targetLang = tlang;
  if (els.tlang) els.tlang.value = targetLang;
});

const CSS = `
:host { all: initial; }
.box {
  position: fixed; right: 16px; bottom: 96px; width: 600px; max-width: calc(100vw - 32px); z-index: 2147483647;
  font: 14px/1.4 "Google Sans", Roboto, Arial, sans-serif; color: #fff;
  background: rgba(20, 20, 24, .86); border-radius: 12px;
  box-shadow: 0 6px 24px rgba(0,0,0,.45); backdrop-filter: blur(6px);
  display: flex; flex-direction: column; overflow: hidden; user-select: text;
}
.bar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; cursor: move;
  background: rgba(255,255,255,.08); font-size: 12px; user-select: none; }
.title { flex: 1; opacity: .85; }
label { opacity: .75; }
select, button { font: inherit; font-size: 12px; color: #fff; background: rgba(255,255,255,.12);
  border: 0; border-radius: 6px; padding: 2px 6px; cursor: pointer; }
select option { color: #000; }
button:hover, select:hover { background: rgba(255,255,255,.22); }
.body { max-height: 260px; overflow-y: auto; padding: 4px 0; }
.row { display: grid; grid-template-columns: 1fr 1fr; animation: in .2s ease-out; }
.row > div { padding: 5px 12px; word-break: break-word; }
.row > .tr { border-left: 1px solid rgba(255,255,255,.18); color: #cfe3ff; }
.row.old { opacity: .6; }
.tr.pending { opacity: .45; }
.status { font-size: 12px; opacity: .85; padding: 4px 12px 8px; display: flex; gap: 8px; align-items: center; }
.status.error { color: #ff8a80; } .status.warn { color: #ffd180; } .status.ok { color: #a5d6a7; }
.bar-progress { height: 3px; background: #1a73e8; width: 0; transition: width .3s; }
@keyframes in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
`;

const opts = (sel) =>
  Object.entries(LANGS)
    .map(([k, v]) => `<option value="${k}"${k === sel ? " selected" : ""}>${v}</option>`)
    .join("");

function build() {
  host = document.createElement("div");
  root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>${CSS}</style>
    <div class="box">
      <div class="bar" id="drag">
        <span class="title">🎙 Субтитры (Whisper)</span>
        <label>Речь</label>
        <select id="lang" title="Язык речи">${opts(speechLang)}</select>
        <label>Перевод</label>
        <select id="tlang" title="Язык перевода">${opts(targetLang)}</select>
        <button id="clear" title="Очистить">⌫</button>
        <button id="close" title="Выключить">✕</button>
      </div>
      <div class="bar-progress" id="prog"></div>
      <div class="body" id="body"></div>
      <div class="status" id="status"><span id="stext"></span><button id="dl" hidden>Загрузить языковой пакет</button></div>
    </div>`;
  els = {
    box: root.querySelector(".box"),
    drag: root.getElementById("drag"),
    lang: root.getElementById("lang"),
    tlang: root.getElementById("tlang"),
    clear: root.getElementById("clear"),
    close: root.getElementById("close"),
    prog: root.getElementById("prog"),
    body: root.getElementById("body"),
    status: root.getElementById("status"),
    stext: root.getElementById("stext"),
    dl: root.getElementById("dl"),
  };

  els.lang.addEventListener("change", () => {
    speechLang = els.lang.value;
    chrome.runtime.sendMessage({ type: "set-lang", lang: speechLang });
    prepareTranslator(speechLang, targetLang);
  });
  els.tlang.addEventListener("change", () => {
    targetLang = els.tlang.value;
    chrome.storage.local.set({ tlang: targetLang });
    prepareTranslator(speechLang, targetLang);
    lines.forEach(translateLine); // re-translate what's on screen
  });
  els.dl.addEventListener("click", async () => {
    els.dl.hidden = true;
    await prepareTranslator(speechLang, targetLang, true);
    lines.forEach(translateLine);
  });
  els.clear.addEventListener("click", () => {
    lines = [];
    els.body.replaceChildren();
  });
  els.close.addEventListener("click", () => chrome.runtime.sendMessage({ type: "close-overlay" }));

  els.drag.addEventListener("pointerdown", (e) => {
    if (e.target.closest("select,button")) return;
    const r = els.box.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    els.drag.setPointerCapture(e.pointerId);
    const move = (ev) => {
      els.box.style.left = Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx)) + "px";
      els.box.style.top = Math.max(0, Math.min(innerHeight - 40, ev.clientY - dy)) + "px";
      els.box.style.right = "auto";
      els.box.style.bottom = "auto";
    };
    const up = () => {
      els.drag.removeEventListener("pointermove", move);
      els.drag.removeEventListener("pointerup", up);
    };
    els.drag.addEventListener("pointermove", move);
    els.drag.addEventListener("pointerup", up);
  });
}

// ---------- translation ----------
const translators = new Map(); // "src>tgt" → Promise<Translator>
let translatorProblem = null;

async function prepareTranslator(src, tgt, userClick = false) {
  if (src === tgt) return null;
  if (!("Translator" in self)) {
    translatorProblem = "Встроенный переводчик Chrome недоступен (нужен Chrome 138+).";
    setStatus(translatorProblem, "warn");
    return null;
  }
  const key = `${src}>${tgt}`;
  if (translators.has(key)) return translators.get(key);
  const p = (async () => {
    const pair = { sourceLanguage: src, targetLanguage: tgt };
    const avail = await Translator.availability(pair);
    if (avail === "unavailable") throw new Error(`Пара ${src}→${tgt} не поддерживается`);
    if (avail !== "available" && !userClick && !navigator.userActivation?.isActive) {
      els.dl.hidden = false; // creating a model download needs a click
      throw Object.assign(new Error("Нужна загрузка языкового пакета для перевода."), { needClick: true });
    }
    return Translator.create({
      ...pair,
      monitor(m) {
        m.addEventListener("downloadprogress", (e) => {
          els.prog.style.width = Math.round(e.loaded * 100) + "%";
          setStatus(`Загрузка языкового пакета ${src}→${tgt}: ${Math.round(e.loaded * 100)}%`);
        });
      },
    });
  })();
  translators.set(key, p);
  p.then(
    () => {
      els.prog.style.width = "0";
      translatorProblem = null;
    },
    (e) => {
      translators.delete(key);
      translatorProblem = e.message || String(e);
      setStatus(translatorProblem, "warn");
    }
  );
  return p.catch(() => null);
}

async function translateLine(line) {
  const cell = line.trEl;
  const ver = ++line.ver;
  if (line.src === targetLang) {
    cell.textContent = "";
    cell.classList.remove("pending");
    return;
  }
  if (!cell.textContent) cell.textContent = "…"; // keep the previous translation while refreshing
  cell.classList.add("pending");
  const tr = await prepareTranslator(line.src, targetLang);
  if (ver !== line.ver) return; // text or language changed while waiting
  try {
    if (!tr) throw new Error("no translator");
    const out = await tr.translate(line.text);
    if (ver !== line.ver) return;
    cell.textContent = out;
    cell.classList.toggle("pending", !line.final);
  } catch {
    if (ver === line.ver) cell.textContent = "—";
  }
}

// ---------- rendering ----------
// Lines are keyed by utterance id: interim (partial) captions update the same row
// until the final text arrives.
function upsertLine(id, text, final) {
  let line = lines.find((l) => l.id === id);
  if (!line) {
    if (!text) return;
    const row = document.createElement("div");
    row.className = "row";
    const orig = document.createElement("div");
    orig.className = "orig";
    const trEl = document.createElement("div");
    trEl.className = "tr";
    row.append(orig, trEl);
    els.body.append(row);
    line = { id, text: "", src: speechLang, t: Date.now(), row, orig, trEl, ver: 0, final: false };
    lines.push(line);
  }
  if (line.final) return; // late interim result after the final one
  if (final && !text) {
    line.row.remove();
    lines = lines.filter((l) => l !== line);
    return;
  }
  line.final = final;
  line.t = Date.now();
  if (text !== line.text) {
    line.text = text;
    line.orig.textContent = text;
    line.orig.style.opacity = final ? "" : ".8";
    translateLine(line);
  } else if (final) {
    line.orig.style.opacity = "";
    translateLine(line);
  }
  prune();
  els.body.scrollTop = els.body.scrollHeight;
}

function prune() {
  const now = Date.now();
  lines = lines.filter((l) => {
    const keep = now - l.t < LINE_TTL_MS;
    if (!keep) l.row.remove();
    return keep;
  });
  while (lines.length > MAX_LINES) lines.shift().row.remove();
  lines.forEach((l, i) => l.row.classList.toggle("old", i < lines.length - 1));
}

function show(lang) {
  if (!host) build();
  if (!host.isConnected) document.documentElement.appendChild(host);
  if (lang) {
    speechLang = lang;
    els.lang.value = lang;
  }
  els.tlang.value = targetLang;
}

function hide() {
  host?.remove();
  lines = [];
  els.body?.replaceChildren();
}

function setStatus(text, level = "info") {
  if (!host) return;
  els.stext.textContent = text;
  els.status.className = "status " + level;
}

function onMessage(msg) {
  switch (msg.type) {
    case "overlay-show":
      show(msg.lang);
      setStatus("Запускаю захват звука…");
      prepareTranslator(speechLang, targetLang);
      break;
    case "overlay-hide":
      hide();
      break;
    case "status":
      show();
      setStatus(msg.text, msg.level);
      if (msg.level === "ok") els.prog.style.width = "0";
      break;
    case "progress":
      show();
      els.prog.style.width = msg.pct + "%";
      break;
    case "caption":
      show();
      upsertLine(msg.id, msg.text, msg.final);
      break;
  }
}

chrome.runtime.onMessage.addListener(onMessage);
const pruneTimer = setInterval(() => host?.isConnected && prune(), 10_000);

// Keep the overlay visible in fullscreen (e.g. fullscreen YouTube player).
function onFullscreen() {
  if (host?.isConnected) (document.fullscreenElement || document.documentElement).appendChild(host);
}
document.addEventListener('fullscreenchange', onFullscreen);

window.__mlcCleanup = () => {
  chrome.runtime.onMessage.removeListener(onMessage);
  clearInterval(pruneTimer);
  document.removeEventListener('fullscreenchange', onFullscreen);
  host?.remove();
};
