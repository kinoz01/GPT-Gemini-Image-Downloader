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
