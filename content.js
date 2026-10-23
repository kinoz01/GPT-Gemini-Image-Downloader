(() => {
  const SCRIPT_VERSION = "1.5.0";
  const EXTENSION_ID = "gpt-image-downloader-root";
  const BUTTON_ID = "gpt-image-downloader-button";
  const TOAST_ID = "gpt-image-downloader-toast";
  const CHAT_HOSTS = new Set(["chatgpt.com", "chat.openai.com", "gemini.google.com"]);
  const IS_GEMINI = location.hostname === "gemini.google.com";
  const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp"]);

  if (window.__gptImageDownloaderInstalled && window.__gptImageDownloaderVersion === SCRIPT_VERSION) {
    window.__gptImageDownloaderEnsureButton?.();
    return;
  }

  document.getElementById(EXTENSION_ID)?.remove();
  window.__gptImageDownloaderInstalled = true;
  window.__gptImageDownloaderVersion = SCRIPT_VERSION;

  let downloading = false;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== "GPT_IMAGE_DOWNLOADER_START") {
      return false;
    }

    startDownload()
      .then((result) => sendResponse(result))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      });

    return true;
  });

  window.__gptImageDownloaderEnsureButton = ensureButton;
  ensureButton();

  function ensureButton() {
    if (!isSupportedConversationPage() || document.getElementById(EXTENSION_ID)) {
      return;
    }

    const root = document.createElement("div");
    root.id = EXTENSION_ID;
    const shadow = root.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          position: fixed;
          right: 18px;
          bottom: 88px;
          z-index: 2147483647;
          font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }

        button {
          align-items: center;
          background: #111827;
          border: 1px solid rgba(255, 255, 255, 0.2);
          border-radius: 8px;
          box-shadow: 0 10px 25px rgba(17, 24, 39, 0.28);
          color: #ffffff;
          cursor: pointer;
          display: inline-flex;
          font: 600 13px/1.1 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          gap: 7px;
          min-height: 38px;
          padding: 0 12px;
          white-space: nowrap;
        }

        button:hover {
          background: #0f172a;
        }

        button:disabled {
          cursor: default;
          opacity: 0.7;
        }

        .icon {
          font-size: 15px;
          line-height: 1;
        }

        @media (max-width: 620px) {
          :host {
            bottom: 78px;
            right: 10px;
          }

          button {
            min-height: 36px;
            padding: 0 10px;
          }
        }
      </style>
      <button id="${BUTTON_ID}" type="button" title="Download all loaded images from this conversation">
        <span class="icon" aria-hidden="true">v</span>
        <span>Download all images</span>
      </button>
    `;

    shadow.getElementById(BUTTON_ID).addEventListener("click", () => {
      startDownload().catch((error) => {
        showToast(error && error.message ? error.message : String(error), "error");
      });
    });

    document.documentElement.appendChild(root);
  }

  async function startDownload() {
    if (downloading) {
      return { ok: false, error: "A download is already running." };
    }

    downloading = true;
    setButtonBusy(true);

    try {
      const images = collectConversationImages();
      if (images.length === 0) {
        const message = "No downloadable conversation images found. Scroll through the conversation first, then try again.";
        showToast(message, "error");
        return { ok: false, error: message, found: 0 };
      }

      const prepared = prepareImagesForDownload(images);
      const localDownloads = prepared.filter((image) => isLocalDownloadUrl(image.url));
      const chromeDownloads = prepared.filter((image) => !isLocalDownloadUrl(image.url));

      showToast(`Found ${prepared.length} image${prepared.length === 1 ? "" : "s"}. Starting downloads...`);

      let localStarted = 0;
      for (const image of localDownloads) {
        triggerAnchorDownload(image.url, image.filename);
        localStarted += 1;
        await delay(80);
      }

      let backgroundResult = { ok: true, started: 0, failed: [] };
      if (chromeDownloads.length > 0) {
        backgroundResult = await chrome.runtime.sendMessage({
          type: "GPT_IMAGE_DOWNLOADER_DOWNLOAD",
          images: chromeDownloads
        });
      }

      if (!backgroundResult || !backgroundResult.ok) {
        throw new Error(backgroundResult?.error || "Downloads could not be started.");
      }

      const started = localStarted + (backgroundResult.started || 0);
      const failed = backgroundResult.failed || [];
      const status = failed.length
        ? `Started ${started} download${started === 1 ? "" : "s"}; ${failed.length} failed.`
        : `Started ${started} download${started === 1 ? "" : "s"}.`;

      showToast(status, failed.length ? "error" : "success");
      return { ok: started > 0, complete: failed.length === 0, found: prepared.length, started, failed };
    } finally {
      downloading = false;
      setButtonBusy(false);
    }
  }

  function collectConversationImages() {
    const seen = new Set();
    const results = [];

    for (const root of getConversationRoots()) {
      for (const element of root.querySelectorAll("img, a[href], [style]")) {
        if (element.matches("img")) {
          addCandidate(results, seen, bestImageSource(element), element, "img");
        } else if (element.matches("a[href]")) {
          // The image's source already covers linked previews; do not download
          // the link as well when it is another rendition of the same image.
          if (!IS_GEMINI || !element.querySelector("img")) {
            addCandidate(results, seen, element.href, element, "link");
          }
        }

        if (element.hasAttribute("style")) {
          for (const url of extractBackgroundUrls(getComputedStyle(element).backgroundImage)) {
            addCandidate(results, seen, url, element, "background");
          }
        }
      }
    }

    return results.sort((a, b) => a.index - b.index);
  }

  function addCandidate(results, seen, rawUrl, element, source) {
    const url = absoluteUrl(rawUrl);
    if (!url || !isDownloadableUrl(url) || !isLikelyConversationImage(element, url, source)) {
      return;
    }

    const key = dedupeKey(url);
    if (seen.has(key)) {
      return;
    }

    seen.add(key);
    results.push({
      url,
      source,
      index: results.length,
      width: imageWidth(element),
      height: imageHeight(element)
    });
  }

  function bestImageSource(img) {
    const srcsetSource = bestSrcsetSource(img.getAttribute("srcset"));
    const dataSrcsetSource = bestSrcsetSource(img.getAttribute("data-srcset"));
    const parentLink = img.closest("a[href]")?.href;
    const candidates = [
      srcsetSource,
      dataSrcsetSource,
      img.getAttribute("data-original"),
      img.getAttribute("data-src"),
      img.currentSrc,
      img.getAttribute("src"),
      parentLink
    ];

    return candidates.map(absoluteUrl).find((url) => url && isDownloadableUrl(url));
  }

  function bestSrcsetSource(srcset) {
    if (!srcset) {
      return null;
    }

    const candidates = srcset
      .split(/\s*,\s+/)
      .map((candidate) => {
        const parts = candidate.trim().split(/\s+/);
        const url = parts[0];
        const descriptor = parts[1] || "";
        const width = descriptor.endsWith("w") ? Number.parseInt(descriptor, 10) : 0;
        const density = descriptor.endsWith("x") ? Number.parseFloat(descriptor) * 1000 : 0;
        return { url, score: width || density || 1 };
      })
      .filter((candidate) => candidate.url);

    candidates.sort((a, b) => b.score - a.score);
    return candidates[0]?.url || null;
  }

  function isLikelyConversationImage(element, url, source) {
    if (!element || element.closest(`#${EXTENSION_ID}`)) {
      return false;
    }

    if (element.closest("nav, header, footer, aside, [role='navigation'], [data-testid*='composer']")) {
      return false;
    }

    if (IS_GEMINI && (
      element.closest("input-container, mat-sidenav, bard-sidenav, user-avatar, .avatar, [contenteditable='true']") ||
      isGoogleAccountImage(url)
    )) {
      return false;
    }

    const width = imageWidth(element);
    const height = imageHeight(element);
    const largestSide = Math.max(width, height);
    const smallestSide = Math.min(width, height);
    const contentHost = hasKnownContentHost(url) || (IS_GEMINI && source !== "link" &&
      isGoogleImageUrl(url) && Boolean(element.closest("generated-image, single-image, user-query")));

    if (source === "link" && !looksLikeImageUrl(url) && !contentHost) {
      return false;
    }

    if (largestSide < 160 && !contentHost) {
      return false;
    }

    if (smallestSide < 48 && !contentHost) {
      return false;
    }

    const alt = "alt" in element ? String(element.alt || "").toLowerCase() : "";
    const label = String(element.getAttribute?.("aria-label") || "").toLowerCase();
    if ((alt.includes("avatar") || alt.includes("logo") || label.includes("avatar")) && largestSide < 320) {
      return false;
    }

    return true;
  }

  function imageWidth(element) {
    const rect = element.getBoundingClientRect();
    return Math.round(Math.max(rect.width || 0, element.naturalWidth || 0, element.clientWidth || 0));
  }

  function imageHeight(element) {
    const rect = element.getBoundingClientRect();
    return Math.round(Math.max(rect.height || 0, element.naturalHeight || 0, element.clientHeight || 0));
  }

  function prepareImagesForDownload(images) {
    const folder = `${IS_GEMINI ? "Gemini" : "GPT"} Images/${timestamp()}`;
    const prefix = IS_GEMINI ? "gemini" : "gpt";
    return images.map((image, index) => {
      const number = String(index + 1).padStart(3, "0");
      const extension = guessExtension(image.url);
      return {
        url: image.url,
        filename: `${folder}/${prefix}-image-${number}.${extension}`
      };
    });
  }

  function isDownloadableUrl(url) {
    if (!url || url.startsWith("chrome-extension:")) {
      return false;
    }

    if (url.startsWith("data:") && !/^data:image\//i.test(url)) {
      return false;
    }

    if (/^data:image\/svg/i.test(url) || url.includes("image/svg+xml") || /\.svg(?:[?#]|$)/i.test(url)) {
      return false;
    }

    return url.startsWith("http:") || url.startsWith("https:") || isLocalDownloadUrl(url);
  }

  function isLocalDownloadUrl(url) {
    return url.startsWith("blob:") || url.startsWith("data:");
  }

  function looksLikeImageUrl(url) {
    if (isLocalDownloadUrl(url)) {
      return true;
    }

    try {
      const parsed = new URL(url);
      const extension = parsed.pathname.split(".").pop()?.toLowerCase() || "";
      return IMAGE_EXTENSIONS.has(extension);
    } catch {
      return false;
    }
  }

  function hasKnownContentHost(url) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      const full = parsed.href.toLowerCase();
      return (
        host.endsWith(".oaiusercontent.com") ||
        host.endsWith(".blob.core.windows.net") ||
        (IS_GEMINI && isGoogleImageUrl(url) && /^\/(?:rd-)?gg(?:-dl)?\//.test(parsed.pathname)) ||
        full.includes("/file-") ||
        full.includes("/files/") ||
        full.includes("/backend-api/files/")
      );
    } catch {
      return false;
    }
  }

  function isGoogleImageUrl(url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host === "googleusercontent.com" || host.endsWith(".googleusercontent.com");
    } catch {
      return false;
    }
  }

  function isGoogleAccountImage(url) {
    return isGoogleImageUrl(url) && /^\/a(?:-)?\//.test(new URL(url).pathname);
  }

  function extractBackgroundUrls(backgroundImage) {
    if (!backgroundImage || backgroundImage === "none") {
      return [];
    }

    const urls = [];
    const regex = /url\((["']?)(.*?)\1\)/g;
    let match = regex.exec(backgroundImage);
    while (match) {
      urls.push(match[2]);
      match = regex.exec(backgroundImage);
    }

    return urls;
  }

  function absoluteUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") {
      return null;
    }

    try {
      return new URL(rawUrl.trim(), document.baseURI).href;
    } catch {
      return null;
    }
  }

  function dedupeKey(url) {
    try {
      const parsed = new URL(url);
      parsed.hash = "";
      // Ignore Google's display-size suffix only for comparison. Keep the
      // actual download URL intact, including its signature and size options.
      if (IS_GEMINI && isGoogleImageUrl(url)) {
        parsed.pathname = parsed.pathname.replace(/=[sw]\d+(?:-[a-z0-9]+)*$/i, "");
      }
      for (const key of ["w", "width", "h", "height", "q", "quality", "format", "fit", "resize"]) {
        parsed.searchParams.delete(key);
      }
      return parsed.href;
    } catch {
      return url;
    }
  }

  function guessExtension(url) {
    if (url.startsWith("data:image/")) {
      const mime = url.slice("data:image/".length).split(/[;,]/)[0].toLowerCase();
      return normalizeExtension(mime);
    }

    try {
      const parsed = new URL(url);
      const extension = parsed.pathname.split(".").pop()?.toLowerCase() || "";
      if (IMAGE_EXTENSIONS.has(extension)) {
        return normalizeExtension(extension);
      }

      if (IS_GEMINI && isGoogleImageUrl(url)) {
        if (/=[sw]\d+(?:-[a-z0-9]+)*-rj(?:-|$)/i.test(parsed.pathname)) {
          return "jpg";
        }
        if (/=[sw]\d+(?:-[a-z0-9]+)*-rw(?:-|$)/i.test(parsed.pathname)) {
          return "webp";
        }
      }
    } catch {
      return "png";
    }

    if (url.includes("oaidalle") || url.includes("blob.core.windows.net")) {
      return "png";
    }

    return "png";
  }

  function normalizeExtension(extension) {
    if (extension === "jpeg") {
      return "jpg";
    }

    if (extension === "svg+xml") {
      return "svg";
    }

    return IMAGE_EXTENSIONS.has(extension) ? extension : "png";
  }

  function triggerAnchorDownload(url, filename) {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename.split("/").pop() || "gpt-image.png";
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }

  function timestamp() {
    const date = new Date();
    const pad = (number) => String(number).padStart(2, "0");
    return [
      date.getFullYear(),
      pad(date.getMonth() + 1),
      pad(date.getDate())
    ].join("-") + "_" + [
      pad(date.getHours()),
      pad(date.getMinutes()),
      pad(date.getSeconds())
    ].join("-");
  }

  function setButtonBusy(isBusy) {
    const button = document
      .getElementById(EXTENSION_ID)
      ?.shadowRoot
      ?.getElementById(BUTTON_ID);

    if (!button) {
      return;
    }

    button.disabled = isBusy;
    button.querySelector("span:last-child").textContent = isBusy ? "Downloading..." : "Download all images";
  }

  function showToast(message, tone = "info") {
    const oldToast = document.getElementById(TOAST_ID);
    oldToast?.remove();

    const toast = document.createElement("div");
    toast.id = TOAST_ID;
    toast.textContent = message;
    toast.style.cssText = [
      "position: fixed",
      "right: 18px",
      "bottom: 136px",
      "z-index: 2147483647",
      "max-width: min(360px, calc(100vw - 28px))",
      "box-sizing: border-box",
      "padding: 10px 12px",
      "border-radius: 8px",
      "box-shadow: 0 12px 30px rgba(17, 24, 39, 0.25)",
      "font: 500 13px/1.35 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      "color: #fff",
      `background: ${tone === "error" ? "#b42318" : tone === "success" ? "#067647" : "#111827"}`
    ].join(";");

    document.documentElement.appendChild(toast);
    window.setTimeout(() => toast.remove(), tone === "error" ? 6500 : 4200);
  }

  function getConversationRoots() {
    if (IS_GEMINI) {
      const turns = document.querySelectorAll("model-response, user-query");
      if (turns.length) {
        return turns;
      }
    }

    return [
      (IS_GEMINI && document.querySelector("chat-history")) ||
      document.querySelector("main") || document.querySelector('[role="main"]') || document.body
    ];
  }

  function isSupportedConversationPage() {
    return location.protocol === "https:" && CHAT_HOSTS.has(location.hostname);
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
