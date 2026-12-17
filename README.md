# Live Captions (Whisper)

A Chrome extension that captures the audio of the current tab (Google Meet, YouTube, any website), transcribes speech with a **local** Whisper neural network, translates it with Chrome's built-in on-device translator, and shows the result in a draggable overlay in the corner of the page.

![Screenshot: original text on the left, translation on the right](docs/screenshot.webp)

## Features

- **Works on any tab** – Meet calls, YouTube, streams, lectures. Only the audio played by the tab is captured; your microphone is never recorded.
- **Local speech recognition** – [Whisper](https://github.com/openai/whisper) via [transformers.js](https://github.com/huggingface/transformers.js). WebGPU (`whisper-small`) with an automatic WASM fallback (`whisper-base`). No API keys, no audio leaves your machine.
- **Live (streaming) captions** – the current phrase is updated every ~1.2 s while the speaker is still talking, then finalized after a short pause.
- **Side-by-side translation** – original on the left, translation on the right, every phrase aligned in its own row. Uses Chrome's built-in [Translator API](https://developer.chrome.com/docs/ai/translator-api) (on-device, free).
- **Languages** – Italian, Russian, English for both speech and translation (defaults: speech Italian, translation Russian).
- Draggable overlay, stays visible in fullscreen players, survives page navigation.

## Install

Requirements: Chrome 138+ (Chrome 116+ works, but without translation), Node.js 18+.

```
npm install
npm run build
```

Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the `dist` folder.

## Usage

1. Open a tab with audio (a Meet call, a YouTube video, …).
2. Click the extension icon – the overlay appears. Click the icon again to stop.
3. On the first run the Whisper model is downloaded (~600 MB for WebGPU, ~75 MB for WASM) and cached afterwards.
4. Pick the **speech** language (the language being spoken) and the **translation** language in the overlay header.
5. The first time a language pair is used Chrome may need to download a translation pack – click the **Download language pack** button if it appears.

The icon shows a red `!` on pages the extension cannot access (`chrome://`, the Chrome Web Store, …).

## How it works

```
tab audio ──tabCapture──▶ offscreen document ──▶ energy VAD / utterance segmenter
                                                        │
                                  Whisper worker (WebGPU / WASM) ◀┘
                                                        │
                    background service worker ──▶ overlay (content script) ──▶ Translator API
```

- `src/background.js` – toolbar click, offscreen document lifecycle, message routing, overlay injection (`activeTab` + `scripting`, no broad host permissions).
- `src/offscreen.js` – captures the tab stream, plays it back to the speakers, splits it into utterances and schedules interim/final recognition jobs.
- `src/whisper-worker.js` – runs the model off the main thread.
- `src/content.js` – the two-column overlay and translation.

## Tuning

Constants at the top of `src/offscreen.js`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `SILENCE_END_MS` | 500 | Pause that ends a phrase. Lower = faster, but phrases are cut more often. |
| `MAX_UTTERANCE_MS` | 10000 | Force-split for long monologues. |
| `PARTIAL_EVERY_CHUNKS` | 12 | Interim update interval in 100 ms units. Raise it to reduce GPU load. |

The models are configured in `src/whisper-worker.js` (`CONFIGS`). A smaller model is faster but less accurate.

## Notes and limitations

- Whisper may produce spurious text on music or noise; common hallucinations are filtered, but not all.
- Chrome starts the translation-pack download only after a user gesture, hence the download button.
- Only Italian, Russian and English are exposed in the UI; add more codes in `src/content.js` (`LANGS`) and `src/background.js` if you need them.
