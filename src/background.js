// Service worker: handles the toolbar click, owns the offscreen document and
// routes messages between offscreen (audio + Whisper) and the Meet tab (overlay).

const OFFSCREEN_URL = "offscreen.html";

async function getActiveTabId() {
  const { activeTabId } = await chrome.storage.session.get("activeTabId");
  return activeTabId ?? null;
}
const setActiveTabId = (id) =>
  id == null ? chrome.storage.session.remove("activeTabId") : chrome.storage.session.set({ activeTabId: id });

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (existing.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
    justification: "Capture Google Meet tab audio and run speech recognition",
  });
}

async function closeOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (existing.length) await chrome.offscreen.closeDocument();
}

function toTab(tabId, msg) {
  return chrome.tabs.sendMessage(tabId, msg).catch(() => {});
}

// Inject the overlay script on demand (activeTab grants access after the toolbar click).
async function injectOverlay(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
}

async function startCapture(tab) {
  let { lang = "it" } = await chrome.storage.local.get("lang");
  if (!["it", "ru", "en"].includes(lang)) lang = "it";
  try {
    await injectOverlay(tab.id);
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    await ensureOffscreen();
    await setActiveTabId(tab.id);
    await chrome.runtime.sendMessage({ target: "offscreen", type: "start", streamId, lang });
    await chrome.action.setBadgeText({ tabId: tab.id, text: "ON" });
    await chrome.action.setBadgeBackgroundColor({ color: "#1a73e8" });
    toTab(tab.id, { type: "overlay-show", lang });
  } catch (e) {
    console.error("start failed", e);
    toTab(tab.id, { type: "overlay-show", lang });
    toTab(tab.id, { type: "status", text: "Не удалось начать захват: " + (e.message || e), level: "error" });
  }
}

async function stopCapture() {
  const tabId = await getActiveTabId();
  await setActiveTabId(null);
  try {
    await chrome.runtime.sendMessage({ target: "offscreen", type: "stop" });
  } catch {}
  await closeOffscreen();
  if (tabId != null) {
    chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
    toTab(tabId, { type: "overlay-hide" });
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!/^https?:/.test(tab.url || "") || /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(tab.url)) {
    chrome.action.setBadgeText({ tabId: tab.id, text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
    setTimeout(() => chrome.action.setBadgeText({ tabId: tab.id, text: "" }).catch(() => {}), 2000);
    return;
  }
  if ((await getActiveTabId()) === tab.id) await stopCapture();
  else {
    if ((await getActiveTabId()) != null) await stopCapture();
    await startCapture(tab);
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.target === "offscreen") return; // addressed to the offscreen doc

  (async () => {
    const tabId = await getActiveTabId();
    switch (msg.type) {
      // offscreen → tab
      case "caption":
      case "status":
      case "progress":
        if (tabId != null) toTab(tabId, msg);
        break;
      // tab → offscreen
      case "set-lang":
        await chrome.storage.local.set({ lang: msg.lang });
        chrome.runtime.sendMessage({ target: "offscreen", type: "set-lang", lang: msg.lang }).catch(() => {});
        break;
      case "close-overlay":
        await stopCapture();
        break;
    }
  })();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await getActiveTabId()) === tabId) await stopCapture();
});
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  // The capture survives page navigations, but the overlay does not: re-inject it.
  if (info.status === "complete" && (await getActiveTabId()) === tabId) {
    try {
      await injectOverlay(tabId);
      const { lang = "it" } = await chrome.storage.local.get("lang");
      toTab(tabId, { type: "overlay-show", lang });
    } catch {
      // page we may not script (e.g. error page) — keep capturing silently
    }
  }
});
