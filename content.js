(() => {
  const SCRIPT_VERSION = "1.11.0";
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

  try { window.__gptImageDownloaderCleanup?.(); } catch { /* Previous extension context was invalidated. */ }
  document.getElementById(EXTENSION_ID)?.remove();
  window.__gptImageDownloaderInstalled = true;
  window.__gptImageDownloaderVersion = SCRIPT_VERSION;

  const RELOAD_MESSAGE = "The extension was reloaded or updated. Refresh this conversation tab, then start the download again.";
  let contextInvalid = false;
  function runtimeAvailable() {
    try { return Boolean(chrome.runtime?.id); } catch { return false; }
  }
  function invalidateContext() {
    if (contextInvalid) return;
    contextInvalid = true;
    window.__gptImageDownloaderInstalled = false;
    window.__gptImageDownloaderCleanup?.();
    setButtonBusy(false);
    showToast(RELOAD_MESSAGE, "error");
  }
  function errorMessage(error) {
    const message = error?.message || String(error);
    if (contextInvalid || !runtimeAvailable() || /extension context invalidated/i.test(message)) {
      invalidateContext();
      return RELOAD_MESSAGE;
    }
    return message;
  }

  let downloading = false;
  let activeJob = null;
  let route = conversationKey();
  let previousImages = new Map();
  let staleImages = new Map();

  const onMessage = (message, sender, sendResponse) => {
    if (!message || message.type !== "GPT_IMAGE_DOWNLOADER_START") {
      return false;
    }

    const respond = (result) => {
      try { sendResponse(result); } catch { /* The requesting context was closed or reloaded. */ }
    };
    startDownload(message.mode)
      .then(respond)
      .catch((error) => {
        respond({
          ok: false,
          error: errorMessage(error)
        });
      });

    return true;
  };
  chrome.runtime.onMessage.addListener(onMessage);

  // SPA navigation can leave the previous thread mounted during loading.
  // Remember its actual nodes/sources, not a global cache of download URLs.
  function syncConversation() {
    if (!runtimeAvailable() || contextInvalid) { invalidateContext(); return; }
    const next = conversationKey();
    if (route !== next) {
      staleImages = previousImages;
      route = next;
      activeJob?.controller.abort();
      document.getElementById(TOAST_ID)?.remove();
    }
    previousImages = new Map(getConversationRoots().flatMap((root) => Array.from(root.querySelectorAll("img")))
      .filter((img) => !isHidden(img) && isLikelyConversationImage(img, bestImageSource(img), "img"))
      .map((img) => [img, bestImageSource(img)]));
    ensureButton();
  }
  const observer = new MutationObserver(syncConversation);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset", "hidden", "aria-hidden"] });
  const routeTimer = setInterval(syncConversation, 200);
  window.addEventListener("popstate", syncConversation);
  window.__gptImageDownloaderCleanup = () => {
    activeJob?.controller.abort();
    clearInterval(routeTimer);
    observer.disconnect();
    window.removeEventListener("popstate", syncConversation);
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch { /* Old runtime is gone. */ }
  };

  window.__gptImageDownloaderEnsureButton = ensureButton;
  ensureButton();
  syncConversation();

  function ensureButton() {
    if (!isSupportedConversationPage() || document.getElementById(EXTENSION_ID)) {
      return;
    }

    const root = document.createElement("div");
    root.id = EXTENSION_ID;
    const shadow = root.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `:host {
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
          border-radius: 14px;
          box-shadow: 0 10px 25px rgba(17, 24, 39, 0.28);
          color: #ffffff;
          cursor: pointer;
          display: inline-flex;
          font: 600 13px/1.1 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          justify-content: center;
          width: 44px;
          height: 44px;
          padding: 0;
          white-space: nowrap;
        }

        .dock { position: relative; padding: 8px; margin: -8px; }
        .actions {
          position: absolute; right: 100%; top: 0; padding: 8px 0 8px 8px;
          opacity: 0; visibility: hidden; transform: translateX(18px) scale(.82);
          transform-origin: right center; pointer-events: none;
          transition: opacity 180ms ease, transform 260ms cubic-bezier(.2,.8,.2,1), visibility 180ms;
        }
        .dock:hover .actions, .dock:focus-within .actions, .dock[data-open] .actions {
          opacity: 1; visibility: visible; transform: translateX(0) scale(1); pointer-events: auto;
        }
        button { transition: background 180ms ease, transform 180ms ease, box-shadow 180ms ease; }
        button.loaded { background: #0f766e; border-color: #5eead455; }
        button.loaded:hover { background: #115e59; }
        button:not(:disabled):hover { transform: translateY(-3px); box-shadow: 0 12px 28px #0005; }
        button:not(:disabled):active { transform: translateY(0) scale(.95); }
        @media (prefers-reduced-motion: reduce) { .actions, button { transition: none; } }
        button:hover {
          background: #0f172a;
        }

        button:disabled {
          cursor: default;
          opacity: 0.7;
        }

        button:focus-visible { outline: 3px solid #5eead4; outline-offset: 3px; }
        svg { width: 24px; height: 24px; }
        button[aria-busy="true"] svg { animation: pulse 1s ease-in-out infinite alternate; }
        @keyframes pulse { to { opacity: .35; } }
        @media (prefers-reduced-motion: reduce) { button[aria-busy="true"] svg { animation: none; } }

        @media (max-width: 620px) {
          :host {
            bottom: 78px;
            right: 10px;
          }

          button {
            width: 40px;
            height: 40px;
          }
        }`;
    const button = document.createElement("button");
    button.id = BUTTON_ID;
    button.type = "button";
    button.title = "Download conversation images";
    button.setAttribute("aria-label", button.title);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(name, value);
    for (const [tag, attrs] of [
      ["path", { d: "M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6" }],
      ["circle", { cx: "8", cy: "8", r: "1.5" }],
      ["path", { d: "m3 17 6-6 5 5 2-2M18 2v9m-3-3 3 3 3-3" }]
    ]) {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
      svg.appendChild(node);
    }
    button.appendChild(svg);
    const dock = document.createElement("div");
    dock.className = "dock";
    const actions = document.createElement("div");
    actions.className = "actions";
    const loadedButton = button.cloneNode(true);
    loadedButton.id = BUTTON_ID + "-loaded";
    loadedButton.title = "Download loaded images (no scrolling)";
    loadedButton.setAttribute("aria-label", loadedButton.title);
    loadedButton.dataset.label = loadedButton.title;
    loadedButton.className = "loaded";
    button.title = "Download full conversation (scroll from top)";
    button.setAttribute("aria-label", button.title);
    button.dataset.label = button.title;
    // Give the scan action an upward arrow; the loaded action keeps the image/download icon.
    button.querySelector("svg").replaceChildren();
    for (const d of ["M12 16V3m-4 4 4-4 4 4", "M4 13v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6", "M4 10h3m10 0h3"]) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      button.querySelector("svg").appendChild(path);
    }
    actions.appendChild(loadedButton);
    dock.append(button, actions);
    shadow.append(style, dock);
    loadedButton.addEventListener("click", () => {
      startDownload("loaded").catch(error => showToast(errorMessage(error), "error"));
    });
    dock.addEventListener("keydown", event => {
      if (event.key === "Escape") { dock.removeAttribute("data-open"); shadow.activeElement?.blur(); }
    });

    shadow.getElementById(BUTTON_ID).addEventListener("click", event => {
      if (event.detail > 0 && window.matchMedia?.("(hover: none)").matches && !dock.hasAttribute("data-open")) {
        dock.setAttribute("data-open", "");
        return;
      }
      startDownload().catch((error) => {
        showToast(error && error.message ? error.message : String(error), "error");
      });
    });

    document.documentElement.appendChild(root);
  }

  async function startDownload(mode = "full") {
    mode = mode === "loaded" ? "loaded" : "full";
    if (contextInvalid || !runtimeAvailable()) {
      invalidateContext();
      showToast(RELOAD_MESSAGE, "error");
      return { ok: false, complete: false, error: RELOAD_MESSAGE, status: RELOAD_MESSAGE };
    }
    syncConversation();
    if (downloading) return { ok: false, error: "A download is already running." };

    const job = { id: crypto.randomUUID(), mode, route, controller: new AbortController(), decoded: new WeakMap() };
    activeJob = job;
    downloading = true;
    setButtonBusy(true);
    let started = 0;
    let fullSizeCompleted = 0;
    let found = 0;
    const failed = [];
    const seen = new Set();
    const folder = `${IS_GEMINI ? "Gemini" : "GPT"} Images/${timestamp()}`;
    let scroller;
    let originalTop;
    let scanFinished = false;

    try {
      const retained = await chrome.runtime.sendMessage({ type: "GPT_IMAGE_DOWNLOADER_BATCH_BEGIN", id: job.id });
      if (!retained?.ok) throw new Error(retained?.error || "Could not start the background batch. Reload the extension and refresh this page.");
      showToast(mode === "loaded" ? "Downloading already-loaded images without scrolling." : "Loading conversation images. You can switch tabs; leave this conversation open.");
      await waitForConversation(job);
      scroller = getConversationScroller();
      originalTop = scroller?.scrollTop;
      const batches = mode === "loaded" ? [collectConversationImages(scroller, true)] : scanConversation(job, scroller);
      for await (const images of batches) {
        for (const image of images) {
          assertCurrentJob(job);
          if (mode === "loaded" && (!isCurrentImage(image) || !imageIsLoaded(image.element))) continue;
          if (image.source === "img") {
            if (!image.element.isConnected || isHidden(image.element)) continue;
            await waitForImage(image.element, job);
            if (!image.element.isConnected) continue;
            image.url = bestImageSource(image.element);
          }
          const key = dedupeKey(image.url);
          if (seen.has(key)) continue;
          seen.add(key);
          found += 1;
          image.filename = `${folder}/${IS_GEMINI ? "gemini" : "gpt"}-image-${String(found).padStart(3, "0")}.${guessExtension(image.url)}`;
          setButtonBusy(true, `Downloading image ${found}`);
          showToast(`Downloading image ${found}. ${started} downloaded or started.`);
          if (image.nativeFullSize) {
            const result = await downloadGeminiFullSize(image, job);
            assertCurrentJob(job);
            if (result.retry) {
              seen.delete(key);
              found -= 1;
              continue;
            }
            if (result.ok) {
              fullSizeCompleted += 1;
              started += 1;
              continue;
            }
            failed.push({ url: image.url, error: result.error });
            if (result.fatal) throw new Error(result.error);
            continue;
          }
          assertCurrentJob(job);
          if (isLocalDownloadUrl(image.url) && !image.element.isConnected) {
            failed.push({ url: image.url, error: "The image was unloaded before downloading." });
            continue;
          }
          // One request at a time keeps navigation cancellation in this page,
          // instead of leaving an old thread's batch queued in the worker.
          const downloadUrl = await transferableImageUrl(image.url, job);
          if (downloadUrl.startsWith("data:image/")) {
            image.filename = image.filename.replace(/\.[^/.]+$/, `.${guessExtension(downloadUrl)}`);
          }
          assertCurrentJob(job);
          const result = await chrome.runtime.sendMessage({
            type: "GPT_IMAGE_DOWNLOADER_DOWNLOAD",
            images: [{ url: downloadUrl, filename: image.filename }]
          });
          if (!result?.ok) throw new Error(result?.error || "Downloads could not be started.");
          started += result.started || 0;
          failed.push(...(result.failed || []));
          assertCurrentJob(job);
        }
      }
      if (!found) throw new Error(mode === "loaded" ? "No loaded images found in this conversation. Wait for an image to load or use the full-conversation mode." : "No downloadable images found in this conversation. Wait for the conversation to load, then try again.");
      scanFinished = true;
      const summary = fullSizeCompleted === started && fullSizeCompleted
        ? `Saved ${fullSizeCompleted} full-size image${fullSizeCompleted === 1 ? "" : "s"}.`
        : `Started ${started} download${started === 1 ? "" : "s"}${fullSizeCompleted ? ` (${fullSizeCompleted} full-size images saved)` : ""}.`;
      const status = summary + (failed.length ? ` ${failed.length} failed. ${failed[0].error}` : "");
      showToast(status, failed.length ? "warning" : "success");
      return { ok: started > 0, complete: failed.length === 0, found, started, fullSizeCompleted, failed, status, error: started ? undefined : status };
    } catch (error) {
      const status = `${errorMessage(error)}${started ? ` ${started} downloads had already started or finished.` : ""}`;
      showToast(status, "error");
      return { ok: false, complete: false, found, started, fullSizeCompleted, failed, status, error: status };
    } finally {
      try { await chrome.runtime.sendMessage({ type: "GPT_IMAGE_DOWNLOADER_BATCH_END", id: job.id }); } catch { /* Extension reloaded. */ }
      // Never move the new conversation when an old batch is cancelled.
      if (mode === "full" && scanFinished && !job.controller.signal.aborted && conversationKey() === job.route && scroller?.isConnected) scroller.scrollTop = originalTop;
      if (activeJob === job) activeJob = null;
      downloading = false;
      setButtonBusy(false);
    }
  }

  function conversationKey() {
    return location.origin + location.pathname;
  }

  function assertCurrentJob(job) {
    if (contextInvalid || !runtimeAvailable()) throw new Error(errorMessage(new Error(RELOAD_MESSAGE)));
    if (job.controller.signal.aborted || conversationKey() !== job.route) {
      throw new Error("Download stopped because the conversation changed. Start again in the current conversation.");
    }
  }

  function getConversationScroller() {
    const root = getConversationRoots()[0];
    const candidates = new Set();
    for (let node = root; node; node = node.parentElement) candidates.add(node);
    for (const node of root?.querySelectorAll("div, section, infinite-scroller, chat-history") || []) candidates.add(node);
    for (const node of candidates) {
      if (node.scrollHeight > node.clientHeight + 8 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
    }
    return document.scrollingElement || document.documentElement;
  }

  async function waitForConversation(job) {
    // Give SPA navigation a chance to replace the old thread. Old image nodes
    // stay excluded until their source changes, even if the request is slow.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await delay(200);
      assertCurrentJob(job);
      syncConversation();
      if (attempt >= 2 && getConversationRoots().length &&
          !Array.from(staleImages).some(([img, url]) => img.isConnected && !isHidden(img) && bestImageSource(img) === url)) return;
    }
    throw new Error("The conversation is still loading. Wait for it to finish, then try again.");
  }

  function isInViewport(element, scroller, placeholder = false) {
    if (isHidden(element, placeholder)) return false;
    // Gemini mounts a sized card containing an img with no src and no box.
    let box = element.closest('generated-image, single-image, [data-testid="generated-image-preview"]') || element;
    let rect = box.getBoundingClientRect();
    // Lazy img nodes may have no layout box until their source arrives.
    while (!rect.height && box.parentElement && !box.matches('main, [data-message-author-role], [data-testid^="conversation-turn-"]')) {
      box = box.parentElement;
      rect = box.getBoundingClientRect();
    }
    const scrollRect = scroller?.getBoundingClientRect();
    const top = scrollRect?.height ? Math.max(0, scrollRect.top) : 0;
    const bottom = scrollRect?.height ? Math.min(window.innerHeight, scrollRect.bottom) : window.innerHeight;
    return rect.bottom > top && rect.top < bottom;
  }

  function imageIsLoaded(img) {
    // complete is also true for an img with no src or a broken source.
    return Boolean((img.currentSrc || img.getAttribute("src"))?.trim()) &&
      img.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
  }

  async function waitForImage(img, job) {
    let lastSource = "";
    let stable = 0;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      assertCurrentJob(job);
      if (!img.isConnected) return;
      const source = img.currentSrc || img.getAttribute("src") || "";
      if (imageIsLoaded(img)) {
        if (job.decoded.get(img)?.source === source && job.decoded.get(img)?.validated) return;
        if (typeof img.decode === "function" && job.decoded.get(img)?.source !== source) {
          const state = { source, ready: false };
          job.decoded.set(img, state);
          // Poll alongside decode so navigation and the loading deadline can
          // still stop a hung decode; never leave an unhandled rejection.
          img.decode().then(() => { state.ready = true; }, () => { state.ready = false; });
        }
        const decoded = typeof img.decode !== "function" || job.decoded.get(img)?.ready;
        stable = decoded && source === lastSource ? stable + 1 : 0;
        if (stable >= 3) {
          job.decoded.set(img, { source, ready: true, validated: true });
          return;
        }
      } else {
        job.decoded.delete(img);
        stable = 0;
      }
      lastSource = source;
      await delay(200);
    }
    throw new Error("An image did not finish loading within 60 seconds. Stopped here so it is not skipped. Wait for it to load, then try again.");
  }

  function imagePlaceholders(root) {
    const explicit = Array.from(root.querySelectorAll('generated-image, single-image, [data-web-image-tile], [data-testid="generated-image-preview"], [aria-busy="true"], [data-loading-indicator], [data-testid*="image-skeleton"], [data-testid*="image-placeholder"]'));
    // Older ChatGPT layouts expose a plain, empty, rounded image-sized surface
    // before they mount an img, test id, or loading indicator.
    if (!IS_GEMINI) for (const node of root.querySelectorAll('div[class], div[style]')) {
      if (node.querySelector('img') || node.textContent.trim() || node.closest('pre, code')) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 96 || rect.height < 96) continue;
      const style = getComputedStyle(node);
      const aspect = (style.aspectRatio && style.aspectRatio !== "auto") || /(?:^|\s)aspect-/.test(node.className);
      const skeleton = /(?:animate-pulse|skeleton|shimmer)/i.test(node.className);
      const surface = style.backgroundColor && !["transparent", "rgba(0, 0, 0, 0)"].includes(style.backgroundColor);
      const rounded = /(?:^|\s)rounded/.test(node.className) || parseFloat(style.borderRadius) > 0;
      const imageShape = rect.width / rect.height >= 0.25 && rect.width / rect.height <= 4;
      if (skeleton || (surface && (aspect || (rounded && imageShape)))) explicit.push(node);
    }
    return [...new Set(explicit)];
  }

  function placeholderIsPending(node) {
    if (node.getAttribute("aria-busy") === "true" || node.hasAttribute("data-loading-indicator")) return true;
    const images = Array.from(node.querySelectorAll("img"));
    if (images.length) return images.some(img => !imageIsLoaded(img));
    // A status role alone often represents loading, not an unavailable image.
    const status = node.matches('[role="status"]') ? node : node.querySelector('[role="status"]');
    const unavailable = status && /image unavailable|image was deleted|image failed to load/i.test(status.textContent + " " + status.getAttribute("aria-label"));
    return !unavailable;
  }

  async function settleImages(job, scroller = getConversationScroller()) {
    let signature = "";
    let stable = 0;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      await delay(200);
      assertCurrentJob(job);
      const roots = getConversationRoots();
      const images = roots.flatMap((root) => Array.from(root.querySelectorAll("img"))).filter((img) => isInViewport(img, scroller));
      const placeholders = roots.flatMap(imagePlaceholders).filter((node) => isInViewport(node, scroller, true));
      const pending = images.some((img) => !imageIsLoaded(img)) || placeholders.some(placeholderIsPending);
      const next = images.map((img) => (img.currentSrc || img.getAttribute("src") || "") + ":" + img.naturalWidth).join("\n") +
        `|${placeholders.length}|${scroller?.scrollHeight}`;
      stable = next === signature && !pending ? stable + 1 : 0;
      signature = next;
      if (stable >= 6) {
        for (const img of images) await waitForImage(img, job);
        // decode can take long enough for another card/source to mount.
        const current = roots.flatMap((root) => Array.from(root.querySelectorAll("img"))).filter((img) => isInViewport(img, scroller));
        if (current.length === images.length && current.every((img, index) => img === images[index] && imageIsLoaded(img) &&
            (typeof img.decode !== "function" || job.decoded.get(img)?.source === (img.currentSrc || img.getAttribute("src"))))) return;
        stable = 0;
      }
    }
    throw new Error("Images in this section are still loading after 60 seconds. Stopped here so they are not skipped. Wait for them to load, then try again.");
  }

  async function* scanConversation(job, scroller) {
    // Repeatedly reaching the top also loads histories that prepend old turns.
    for (let pass = 0, stable = 0; pass < 30 && stable < 3; pass += 1) {
      const height = scroller?.scrollHeight;
      if (scroller) scroller.scrollTop = 0;
      await settleImages(job, scroller);
      stable = scroller?.scrollHeight === height && (scroller?.scrollTop || 0) < 2 ? stable + 1 : 0;
      if (pass === 29 && stable < 3) throw new Error("Older messages are still loading. Run another batch after they finish.");
    }
    let bottomStable = 0;
    for (let step = 0; step < 400; step += 1) {
      assertCurrentJob(job);
      const top = scroller?.scrollTop || 0;
      const height = scroller?.scrollHeight || 0;
      // Downloading/decode can replace a lazy image or mount another one. Drain
      // the section again before advancing; the caller deduplicates saved URLs.
      let drained = false;
      for (let pass = 0; pass < 20; pass += 1) {
        await settleImages(job, scroller);
        const images = collectConversationImages(scroller);
        const signature = images.map((image) => dedupeKey(image.url)).join("\n");
        yield images;
        await settleImages(job, scroller);
        if (collectConversationImages(scroller).map((image) => dedupeKey(image.url)).join("\n") === signature) {
          drained = true;
          break;
        }
      }
      if (!drained) throw new Error("Images in this section keep changing. Stopped here; try again when generation finishes.");
      assertCurrentJob(job);
      if (!scroller?.isConnected) throw new Error("The conversation view was replaced. Start again in the current conversation.");
      // A native download scrolls to its image; resume the traversal position.
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const atBottom = top >= max - 2;
      scroller.scrollTop = atBottom ? max : Math.min(max, top + Math.max(100, scroller.clientHeight * 0.5));
      await settleImages(job, scroller);
      bottomStable = atBottom && scroller.scrollHeight === height ? bottomStable + 1 : 0;
      if (bottomStable >= 3) return;
    }
    throw new Error("Stopped after scanning a very long conversation. Download the remaining section separately.");
  }

  function collectConversationImages(scroller, loadedOnly = false) {
    const seen = new Map();
    const results = [];

    for (const root of getConversationRoots()) {
      for (const element of root.querySelectorAll("img, a[href], [style]")) {
        if (loadedOnly) {
          if (!element.matches("img") || !imageIsLoaded(element) || isHidden(element)) continue;
        } else if (!isInViewport(element, scroller)) continue;
        if (element.matches("img")) {
          addCandidate(results, seen, bestImageSource(element), element, "img");
        } else if (element.matches("a[href]")) {
          // The image's source already covers linked previews; do not download
          // the link as well when it is another rendition of the same image.
          if (!element.querySelector("img")) {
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
    if (!url || !isDownloadableUrl(url) || isHidden(element) || staleImages.get(element) === url ||
        !isLikelyConversationImage(element, url, source)) {
      return;
    }

    const key = dedupeKey(url);
    if (seen.has(key)) {
      const previous = seen.get(key);
      if (source === "img" && previous.source !== "img") {
        previous.element = element;
        previous.source = source;
        previous.nativeFullSize = IS_GEMINI && isGeminiGeneratedImage(element, url);
      }
      return;
    }

    const candidate = {
      url,
      source,
      element,
      nativeFullSize: IS_GEMINI && isGeminiGeneratedImage(element, url),
      index: results.length,
      width: imageWidth(element),
      height: imageHeight(element)
    };
    seen.set(key, candidate);
    results.push(candidate);
  }

  function isGeminiGeneratedImage(element, url) {
    if (element.closest("user-query")) {
      return false;
    }
    return Boolean(element.closest("generated-image") || findGeminiDownloadButton(element) ||
      (isGoogleImageUrl(url) && /^\/(?:rd-)?gg(?:-dl)?\//.test(new URL(url).pathname)) ||
      (element.closest("model-response") && isLocalDownloadUrl(url) && element.closest("single-image")));
  }

  function findGeminiDownloadButton(element) {
    const selector = [
      "download-generated-image-button",
      '[data-test-id="download-generated-image-button"]',
      '[data-test-id="image-download-button"]',
      'button[aria-label*="download full size" i]',
      'button[title*="download full size" i]',
      'gem-icon-button[arialabel*="download full size" i]'
    ].join(", ");

    for (let scope = element; scope && !scope.matches("body, main, chat-history, user-query"); scope = scope.parentElement) {
      // Never borrow another image's control from a shared gallery/response.
      const sources = new Set(Array.from(scope.querySelectorAll("img"))
        .filter((img) => isLikelyConversationImage(img, bestImageSource(img), "img"))
        .map((img) => dedupeKey(bestImageSource(img))));
      if (sources.size > 1) {
        return null;
      }
      const control = scope.querySelector(selector);
      if (control) {
        return control.matches("button") ? control : control.querySelector('button, [role="button"]') || control;
      }
      if (scope.matches("model-response")) {
        break;
      }
    }
    return null;
  }

  function isCurrentImage(image) {
    return image.element.isConnected && !isHidden(image.element) &&
      (image.source !== "img" || dedupeKey(bestImageSource(image.element)) === dedupeKey(image.url));
  }

  async function downloadGeminiFullSize(image, job) {
    assertCurrentJob(job);
    if (!image.element.isConnected) {
      return { ok: false, error: "An image was unloaded. Scroll to it and try again." };
    }

    if (job.mode !== "loaded") image.element.scrollIntoView?.({ block: "center", behavior: "instant" });
    await waitForImage(image.element, job);
    if (!isCurrentImage(image)) return { ok: false, retry: true };
    // Some Gemini versions mount the download control only on hover.
    for (const hoverTarget of new Set([image.element, image.element.closest("generated-image, single-image")])) {
      if (!hoverTarget) continue;
      hoverTarget.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, view: window }));
      hoverTarget.dispatchEvent(new MouseEvent("mouseenter", { view: window }));
      if (typeof PointerEvent === "function") hoverTarget.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    }
    let button = findGeminiDownloadButton(image.element);
    for (let attempt = 0; (!button || button.disabled || button.getAttribute("aria-disabled") === "true") && attempt < 300; attempt += 1) {
      await delay(200);
      assertCurrentJob(job);
      if (!isCurrentImage(image)) return { ok: false, retry: true };
      button = findGeminiDownloadButton(image.element);
    }
    if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") {
      return { ok: false, error: "Gemini's full-size download button is unavailable after waiting 60 seconds. No preview was saved." };
    }

    return new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: "GPT_IMAGE_DOWNLOADER_GEMINI_FULL_SIZE" });
      let settled = false;
      let clicked = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearInterval(heartbeat);
        clearTimeout(timeout);
        job.controller.signal.removeEventListener("abort", cancel);
        try { port.disconnect(); } catch { /* Reloaded extension. */ }
        if (result.error) result = { ...result, error: errorMessage(result.error) };
        resolve(result);
      };
      const cancel = () => finish({ ok: false, fatal: true, error: "The conversation changed." });
      // Messages keep the MV3 worker alive while Gemini prepares the original.
      const heartbeat = setInterval(() => {
        try { port.postMessage({ type: "ping" }); }
        catch (error) { finish({ ok: false, fatal: true, error: errorMessage(error) }); }
      }, 15000);
      const timeout = setTimeout(() => finish({
        ok: false, fatal: true,
        error: "The full-size download timed out. Check Chrome Downloads before trying again."
      }), 240000);
      job.controller.signal.addEventListener("abort", cancel, { once: true });
      port.onDisconnect.addListener(() => finish({
        ok: false, fatal: true,
        error: chrome.runtime.lastError?.message || "The full-size download connection closed. Refresh the page and try again."
      }));
      port.onMessage.addListener((message) => {
        if (message.type === "ready" && !clicked) {
          if (conversationKey() !== job.route || job.controller.signal.aborted) {
            cancel();
            return;
          }
          if (!button.isConnected || !isCurrentImage(image)) {
            finish({ ok: false, retry: true });
            return;
          }
          clicked = true;
          showToast("Waiting for Gemini’s full-size original to finish downloading.");
          button.focus({ preventScroll: true });
          button.click();
        } else if (message.type === "result") {
          finish(message);
        }
      });
      try { port.postMessage({ type: "prepare", filename: image.filename }); }
      catch (error) { finish({ ok: false, fatal: true, error: errorMessage(error) }); }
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

  async function transferableImageUrl(url, job) {
    if (!url.startsWith("blob:")) return url;
    const response = await fetch(url, { signal: job.controller.signal });
    if (!response.ok) throw new Error("The image could not be read from this conversation.");
    const blob = await response.blob();
    if (blob.size > 32 * 1024 * 1024) throw new Error("This image exceeds the 32 MB transfer limit. Download it individually.");
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("The loaded image could not be read."));
      reader.readAsDataURL(blob);
    });
    assertCurrentJob(job);
    return dataUrl;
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

  function setButtonBusy(isBusy, label = "Downloading...") {
    const button = document
      .getElementById(EXTENSION_ID)
      ?.shadowRoot
      ?.getElementById(BUTTON_ID);

    if (!button) {
      return;
    }

    for (const action of button.getRootNode().querySelectorAll("button")) {
      action.disabled = isBusy;
      action.setAttribute("aria-busy", String(isBusy));
      action.title = isBusy ? label : action.dataset.label;
      action.setAttribute("aria-label", action.title);
    }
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
      `background: ${tone === "error" ? "#b42318" : tone === "success" ? "#067647" : tone === "warning" ? "#92400e" : "#111827"}`
    ].join(";");

    document.documentElement.appendChild(toast);
    window.setTimeout(() => toast.remove(), tone === "error" || tone === "warning" ? 10000 : 4200);
  }

  function getConversationRoots() {
    const containers = Array.from(document.querySelectorAll(IS_GEMINI ? "chat-history" : 'main, [role="main"]')).filter((node) => !isHidden(node));
    // A hidden cached conversation may remain mounted next to the active one.
    const container = containers.at(-1);
    const selector = IS_GEMINI ? "model-response, user-query" : '[data-message-author-role], [data-testid^="conversation-turn-"]';
    const turns = Array.from((container || document).querySelectorAll(selector)).filter((node) => !isHidden(node));
    if (turns.length) return turns.filter((node) => !turns.some((other) => other !== node && other.contains(node)));
    return container ? [container] : [];
  }

  function isHidden(element, ignoreOwnAriaHidden = false) {
    for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
      if (node.hidden || node.hasAttribute("inert") || (node.getAttribute("aria-hidden") === "true" && !(ignoreOwnAriaHidden && node === element))) return true;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.contentVisibility === "hidden") return true;
      const owner = node.getAttribute("data-conversation-id");
      const current = location.pathname.match(/\/(?:c|app)\/([^/]+)/)?.[1];
      if (owner && current && owner !== current) return true;
    }
    return false;
  }

  function isSupportedConversationPage() {
    return location.protocol === "https:" && CHAT_HOSTS.has(location.hostname);
  }

  async function delay(ms) {
    if (activeJob && document.visibilityState === "hidden") {
      const result = await chrome.runtime.sendMessage({ type: "GPT_IMAGE_DOWNLOADER_WAIT", ms });
      if (!result?.ok) throw new Error("Background polling stopped. Refresh the conversation and try again.");
      return;
    }
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
