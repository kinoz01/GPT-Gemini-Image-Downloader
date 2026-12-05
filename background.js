// A batch belongs to its source tab, not whichever tab is currently active.
const batchTabs = new Map();
function supportedBatchSender(sender) {
  try {
    return Number.isInteger(sender.tab?.id) && new URL(sender.url).protocol === "https:" &&
      ["chatgpt.com", "chat.openai.com", "gemini.google.com"].includes(new URL(sender.url).hostname);
  } catch { return false; }
}
async function releaseBatch(tabId, id) {
  const batch = batchTabs.get(tabId);
  if (!batch || batch.id !== id) return;
  batchTabs.delete(tabId);
  clearTimeout(batch.timer);
  try { await chrome.tabs.update(tabId, { autoDiscardable: batch.autoDiscardable }); } catch { /* Tab closed. */ }
}
async function retainBatch(sender, id) {
  const tabId = sender.tab.id;
  const previous = batchTabs.get(tabId);
  if (previous) await releaseBatch(tabId, previous.id);
  const tab = await chrome.tabs.get(tabId);
  const batch = { id, route: new URL(sender.url).origin + new URL(sender.url).pathname, autoDiscardable: tab.autoDiscardable !== false };
  await chrome.tabs.update(tabId, { autoDiscardable: false });
  batchTabs.set(tabId, batch);
  const tick = async () => {
    if (batchTabs.get(tabId) !== batch) return;
    try {
      // A bounded API heartbeat also keeps the MV3 worker alive while a site's
      // native download is pending. Never activate or focus the source tab.
      const current = await chrome.tabs.get(tabId);
      if (new URL(current.url).origin + new URL(current.url).pathname !== batch.route) {
        await releaseBatch(tabId, id);
        return;
      }
    } catch { await releaseBatch(tabId, id); return; }
    if (batchTabs.get(tabId) === batch) batch.timer = setTimeout(tick, 10000);
  };
  batch.timer = setTimeout(tick, 10000);
}
chrome.tabs.onRemoved.addListener((tabId) => {
  const batch = batchTabs.get(tabId);
  if (batch) { clearTimeout(batch.timer); batchTabs.delete(tabId); }
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  // Reloading the same URL destroys the old content script too.
  const batch = batchTabs.get(tabId);
  if (batch && change.status === "loading") releaseBatch(tabId, batch.id);
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!supportedBatchSender(sender)) return false;
  if (message?.type === "GPT_IMAGE_DOWNLOADER_WAIT") {
    const ms = Math.min(1000, Math.max(0, Number(message.ms) || 0));
    setTimeout(() => respond({ ok: true }), ms);
    return true;
  }
  if (!["GPT_IMAGE_DOWNLOADER_BATCH_BEGIN", "GPT_IMAGE_DOWNLOADER_BATCH_END"].includes(message?.type)) return false;
  const action = message.type.endsWith("BEGIN") ? retainBatch(sender, message.id) : releaseBatch(sender.tab.id, message.id);
  action.then(() => respond({ ok: true }), error => respond({ ok: false, error: error.message }));
  return true;
});

// Gemini obtains the original through its own signed-in download flow. Watch
// one native download at a time; downloading the conversation img.src instead
// can save a smaller, compressed preview, even with a different size suffix.
let fullSizeDownload = null;
let fullSizeCooldownUntil = 0;

// Gemini can fetch the original successfully while Chrome blocks its second
// page-initiated download. Observe only requests begun by the active job's tab;
// use that exact original URL if no native download appears after the fetch.
const originalRequests = new Map();
const imageRequestFilter = { urls: ["https://*.googleusercontent.com/*"] };
chrome.webRequest.onBeforeRequest.addListener((details) => {
  const pending = fullSizeDownload;
  if (pending && details.tabId === pending.tabId && isOriginalImageUrl(details.url)) {
    originalRequests.set(details.requestId, pending);
  }
}, imageRequestFilter);
chrome.webRequest.onHeadersReceived.addListener((details) => {
  const pending = originalRequests.get(details.requestId);
  if (!pending || pending !== fullSizeDownload || details.statusCode !== 200 || !isOriginalImageUrl(details.url)) return;
  const mime = details.responseHeaders?.find((header) => header.name.toLowerCase() === "content-type")?.value;
  const extension = extensionForDownload({ mime });
  if (extension) pending.original = { url: details.url, extension, requestId: details.requestId };
}, imageRequestFilter, ["responseHeaders"]);
chrome.webRequest.onCompleted.addListener((details) => {
  const pending = originalRequests.get(details.requestId);
  originalRequests.delete(details.requestId);
  if (!pending || pending !== fullSizeDownload || pending.original?.requestId !== details.requestId || pending.id !== null) return;
  clearTimeout(pending.fallbackTimer);
  pending.fallbackTimer = setTimeout(() => saveObservedOriginal(pending), 2000);
}, imageRequestFilter);
chrome.webRequest.onErrorOccurred.addListener((details) => originalRequests.delete(details.requestId), imageRequestFilter);

function isOriginalImageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.endsWith(".googleusercontent.com") &&
      (/^\/(?:rd-)?gg-dl\//.test(url.pathname) ||
        (/^\/(?:rd-)?gg\//.test(url.pathname) && /=s0-d(?:-I)?$/.test(url.pathname)));
  } catch { return false; }
}

function saveObservedOriginal(pending) {
  if (fullSizeDownload !== pending || pending.id !== null || pending.apiStarting) return;
  pending.apiStarting = true;
  chrome.downloads.download({
    url: pending.original.url,
    filename: pending.filename.replace(/\.[^/.]+$/, "") + `.${pending.original.extension}`,
    conflictAction: "uniquify", saveAs: false
  }, (id) => {
    if (fullSizeDownload !== pending) return;
    const error = chrome.runtime.lastError;
    if (error || typeof id !== "number") {
      finishFullSizeDownload({ ok: false, fatal: true, error: error?.message || "Chrome could not save Gemini's original." });
      return;
    }
    pending.id = id;
    waitForFullSizeCompletion(pending);
    // A cached file can finish before the download callback runs.
    chrome.downloads.search({ id }, (items) => {
      if (fullSizeDownload !== pending) return;
      const item = items?.[0];
      if (item?.state === "complete") finishFullSizeDownload({ ok: true });
      else if (item?.state === "interrupted") finishFullSizeDownload({ ok: false, error: "Full-size download interrupted." });
    });
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "GPT_IMAGE_DOWNLOADER_GEMINI_FULL_SIZE") return;
  if (!isGeminiPage(port.sender?.url) || !Number.isInteger(port.sender?.tab?.id)) {
    port.disconnect();
    return;
  }

  port.onMessage.addListener((message) => {
    if (message.type !== "prepare") return;
    if (fullSizeDownload) {
      port.postMessage({ type: "result", ok: false, fatal: true, error: "Another Gemini full-size download is running. Wait for it to finish." });
      return;
    }
    if (Date.now() < fullSizeCooldownUntil) {
      port.postMessage({ type: "result", ok: false, fatal: true, error: "A previous native download may still start. Wait one minute before trying again; no preview was saved." });
      return;
    }
    fullSizeDownload = {
      port,
      tabId: port.sender.tab.id,
      filename: cleanDownloadPath(message.filename),
      createdAt: Date.now(),
      incognito: Boolean(port.sender.tab.incognito),
      id: null,
      timer: setTimeout(() => finishFullSizeDownload({
        ok: false, fatal: true,
        error: "Gemini did not start the full-size download. Allow multiple downloads for Gemini if Chrome prompts, then try again. No preview was saved."
      }), 60000)
    };
    port.postMessage({ type: "ready" });
  });
  port.onDisconnect.addListener(() => {
    if (fullSizeDownload?.port === port) {
      if (fullSizeDownload.id === null) fullSizeCooldownUntil = Date.now() + 60000;
      clearFullSizeDownload();
    }
  });
});

chrome.downloads.onCreated.addListener((item) => {
  claimFullSizeDownload(item);
});

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (!claimFullSizeDownload(item)) {
    suggest();
    return;
  }

  // The native original may be PNG even when the preview URL requests JPEG.
  const extension = extensionForDownload(item);
  if (extension) {
    suggest({
      filename: fullSizeDownload.filename.replace(/\.[^/.]+$/, "") + `.${extension}`,
      conflictAction: "uniquify"
    });
  } else {
    suggest();
    finishFullSizeDownload({ ok: false, error: "Gemini returned a file that is not a supported image." });
  }
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!fullSizeDownload || delta.id !== fullSizeDownload.id) return;
  if (delta.state?.current === "complete") {
    finishFullSizeDownload({ ok: true });
  } else if (delta.state?.current === "interrupted" || delta.error?.current) {
    finishFullSizeDownload({
      ok: false,
      error: `Full-size download interrupted: ${delta.error?.current || "check Chrome Downloads"}.`
    });
  }
});

function claimFullSizeDownload(item) {
  const pending = fullSizeDownload;
  if (!pending) return false;
  if (pending.id !== null) return pending.id === item.id;
  if (pending.apiStarting) return false;
  if (item.byExtensionId || Boolean(item.incognito) !== pending.incognito ||
      Date.parse(item.startTime) < pending.createdAt || !isGeminiImageDownload(item)) {
    return false;
  }
  pending.id = item.id;
  waitForFullSizeCompletion(pending);
  return true;
}

function waitForFullSizeCompletion(pending) {
  clearTimeout(pending.fallbackTimer);
  clearTimeout(pending.timer);
  pending.timer = setTimeout(() => finishFullSizeDownload({
    ok: false, fatal: true,
    error: "The full-size file has not finished downloading. Check Chrome Downloads before trying again."
  }), 180000);
}

function isGeminiImageDownload(item) {
  // Ignore downloads from other sites/extensions and ordinary preview URLs.
  if (item.referrer && !isGeminiPage(item.referrer)) return false;
  return [item.url, item.finalUrl].some((value) => {
    try {
      const url = new URL(value);
      if (url.protocol === "blob:" && url.origin === "https://gemini.google.com") {
        return /^image\//i.test(item.mime) || /Gemini_Generated_Image.*\.(png|jpe?g|webp)$/i.test(item.filename);
      }
      return url.protocol === "https:" && url.hostname.endsWith(".googleusercontent.com") &&
        (isOriginalImageUrl(value) ||
          (isGeminiPage(item.referrer) && /Gemini_Generated_Image.*\.(png|jpe?g|webp)$/i.test(item.filename)));
    } catch {
      return false;
    }
  });
}

function isGeminiPage(value) {
  try {
    return new URL(value).origin === "https://gemini.google.com";
  } catch {
    return false;
  }
}

function extensionForDownload(item) {
  const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "image/bmp": "bmp" };
  const mime = (item.mime || "").split(";")[0].toLowerCase().trim();
  if (extensions[mime]) return extensions[mime];
  if (mime && mime !== "application/octet-stream") return null;
  const extension = item.filename?.match(/\.(png|jpe?g|webp|gif|avif|bmp)$/i)?.[1].toLowerCase();
  return extension === "jpeg" ? "jpg" : extension;
}

function finishFullSizeDownload(result) {
  const port = fullSizeDownload?.port;
  if (result.fatal && fullSizeDownload?.id === null) fullSizeCooldownUntil = Date.now() + 60000;
  clearFullSizeDownload();
  port?.postMessage({ type: "result", ...result });
}

function clearFullSizeDownload() {
  clearTimeout(fullSizeDownload?.timer);
  clearTimeout(fullSizeDownload?.fallbackTimer);
  originalRequests.clear();
  fullSizeDownload = null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "GPT_IMAGE_DOWNLOADER_DOWNLOAD") {
    return false;
  }

  downloadImages(message.images || [])
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error && error.message ? error.message : String(error)
      });
    });

  return true;
});

async function downloadImages(images) {
  let started = 0;
  const failed = [];

  for (const image of images) {
    try {
      await downloadOne(image);
      started += 1;
      await delay(120);
    } catch (error) {
      failed.push({
        url: image.url,
        error: error && error.message ? error.message : String(error)
      });
    }
  }

  return { started, failed };
}

function downloadOne(image) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url: image.url,
        filename: cleanDownloadPath(image.filename),
        conflictAction: "uniquify",
        saveAs: false
      },
      (downloadId) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
          return;
        }

        if (typeof downloadId !== "number") {
          reject(new Error("Chrome did not start the download."));
          return;
        }

        resolve(downloadId);
      }
    );
  });
}

function cleanDownloadPath(path) {
  const fallback = `GPT Images/gpt-image-${Date.now()}.png`;
  if (!path || typeof path !== "string") {
    return fallback;
  }

  return path
    .split("/")
    .map((part) => part.replace(/[\\:*?"<>|]/g, "-").trim())
    .filter(Boolean)
    .join("/") || fallback;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
