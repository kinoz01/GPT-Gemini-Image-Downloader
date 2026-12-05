const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

const contentSource = readFileSync(require.resolve("../content.js"), "utf8");
const backgroundSource = readFileSync(require.resolve("../background.js"), "utf8");
const popupSource = readFileSync(require.resolve("../popup.js"), "utf8");
const GEMINI = "https://gemini.google.com/app/test-conversation";
const preview = (id) => `https://lh3.googleusercontent.com/gg/${id}=s1024-rj`;
const card = (id, control = '<download-generated-image-button><button aria-label="Télécharger en taille réelle"></button></download-generated-image-button>') =>
  `<generated-image><single-image><img src="${preview(id)}"></single-image>${control}</generated-image>`;

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => { for (const fn of listeners) fn(...args); },
    listeners
  };
}

async function until(predicate) {
  for (let i = 0; i < 5000; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail("Expected event did not arrive");
}

function harness(t, html, url = GEMINI) {
  const backgroundRuntime = { onMessage: event(), onConnect: event() };
  const tabStates = new Map();
  const tabUpdates = [];
  const tabs = { onRemoved: event(), onUpdated: event(), get: async id => ({ id, autoDiscardable: true, ...tabStates.get(id) }), update: async (id, changes) => { tabUpdates.push({id, ...changes}); tabStates.set(id, {...tabStates.get(id), ...changes}); } };
  const downloads = { onCreated: event(), onChanged: event(), onDeterminingFilename: event() };
  const webRequest = { onBeforeRequest: event(), onHeadersReceived: event(), onCompleted: event(), onErrorOccurred: event() };
  downloads.search = (query, callback) => callback([]);
  const directDownloads = [];
  const suggestions = [];
  const timers = new Map();
  let timerId = 0;
  downloads.download = (options, callback) => {
    directDownloads.push(options);
    callback(directDownloads.length + 1000);
  };
  const background = vm.createContext({
    chrome: { runtime: backgroundRuntime, downloads, webRequest, tabs }, URL, Date,
    setTimeout(fn, ms) {
      const id = ++timerId;
      timers.set(id, { fn, ms });
      if (ms < 1000) queueMicrotask(() => {
        if (timers.delete(id)) fn();
      });
      return id;
    },
    clearTimeout: (id) => timers.delete(id)
  });
  vm.runInContext(backgroundSource, background);

  const doms = [];
  const connections = [];
  function page(markup, pageUrl = GEMINI, tabId = doms.length + 1) {
    const dom = new JSDOM(markup, { url: pageUrl, runScripts: "outside-only" });
    doms.push(dom);
    const { window } = dom;
    tabStates.set(tabId, {url: pageUrl, autoDiscardable: true});
    Object.defineProperty(window.document, "visibilityState", {configurable:true, get:()=>"visible"});
    Object.defineProperties(window.HTMLImageElement.prototype, {
      complete: { configurable: true, get() { return true; } },
      naturalWidth: { get() { return Number(this.getAttribute("width") || 512); } },
      naturalHeight: { get() { return Number(this.getAttribute("height") || 512); } }
    });
    window.HTMLElement.prototype.getBoundingClientRect = function () {
      const width = Number(this.getAttribute("width") || 512);
      const height = Number(this.getAttribute("height") || 512);
      return { top: 10, bottom: 10 + height, left: 0, right: width, width, height };
    };
    const nativeTimeout = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms) => nativeTimeout(fn, ms <= 200 ? 0 : ms);
    const runtime = {
      id: "test-extension",
      onMessage: event(),
      sendMessage: (message) => new Promise((resolve) => backgroundRuntime.onMessage.emit(
        JSON.parse(JSON.stringify(message)), { url: pageUrl, tab: { id: tabId } }, resolve
      )),
      connect({ name }) {
        let closed = false;
        const client = { name, onMessage: event(), onDisconnect: event() };
        const worker = { name, sender: { url: pageUrl, tab: { id: tabId } }, onMessage: event(), onDisconnect: event() };
        const disconnect = () => {
          if (closed) return;
          closed = true;
          queueMicrotask(() => { client.onDisconnect.emit(); worker.onDisconnect.emit(); });
        };
        client.disconnect = worker.disconnect = disconnect;
        client.postMessage = (message) => queueMicrotask(() => { if (!closed) worker.onMessage.emit(message); });
        worker.postMessage = (message) => queueMicrotask(() => { if (!closed) client.onMessage.emit(message); });
        connections.push({ client, worker, get closed() { return closed; } });
        backgroundRuntime.onConnect.emit(worker);
        return client;
      }
    };
    window.chrome = { runtime };
    window.eval(contentSource);
    return {
      window, runtime,
      start: (mode) => new Promise((resolve) => runtime.onMessage.emit({ type: "GPT_IMAGE_DOWNLOADER_START", mode }, {}, resolve))
    };
  }
  const currentPage = page(html, url);
  t.after(() => {
    for (const connection of connections) connection.client.disconnect();
    for (const dom of doms) {
      dom.window.__gptImageDownloaderCleanup?.();
      dom.window.close();
    }
  });
  return {
    ...currentPage, page, downloads, webRequest, tabs, tabUpdates, tabStates, directDownloads, backgroundRuntime, suggestions, connections, timers,
    fireTimeout(ms) {
      const entry = [...timers].find(([, timer]) => timer.ms === ms);
      assert.ok(entry, `No ${ms}ms timeout pending`);
      timers.delete(entry[0]);
      entry[1].fn();
    },
    created(id, fields = {}) {
      const item = {
        id, url: `https://lh3.googleusercontent.com/gg-dl/original-${id}`, finalUrl: "",
        referrer: "https://gemini.google.com/", mime: "image/png", filename: "Gemini_Generated_Image.png",
        startTime: new Date().toISOString(), incognito: false, state: "in_progress", ...fields
      };
      downloads.onCreated.emit(item);
      downloads.onDeterminingFilename.emit(item, (suggestion) => suggestions.push(suggestion));
      return item;
    },
    complete: (id) => downloads.onChanged.emit({ id, state: { current: "complete" } }),
    interrupt: (id) => downloads.onChanged.emit({ id, state: { current: "interrupted" }, error: { current: "NETWORK_FAILED" } })
  };
}

test("Gemini batch clicks each localized native control, saves PNG originals, and waits for completion", async (t) => {
  const h = harness(t, `<model-response><div class="gallery">${card("first")}${card("second")}</div></model-response>`);
  const clicks = [];
  h.window.document.querySelectorAll("button").forEach((button, index) => button.addEventListener("click", () => clicks.push(index)));
  const resultPromise = h.start();
  await until(() => clicks.length === 1);
  assert.deepEqual(clicks, [0]);
  assert.equal(h.directDownloads.length, 0, "Never download the JPEG preview URLs");
  h.created(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(clicks, [0], "Starting a download is not completion");
  assert.match(h.suggestions[0].filename, /^Gemini Images\/.*\/gemini-image-001\.png$/);
  h.complete(1);
  await until(() => clicks.length === 2);
  h.created(2, { mime: "image/webp" });
  h.complete(2);
  const result = await resultPromise;
  assert.equal(result.ok, true);
  assert.equal(result.fullSizeCompleted, 2);
  assert.equal(result.found, 2);
  assert.match(result.status, /Saved 2 full-size images/);
  assert.match(h.suggestions[1].filename, /gemini-image-002\.webp$/);
  assert.equal(h.timers.size, 0);
  assert.ok(h.connections.every((port) => port.closed));
});

test("fresh generated blob images use the native original, not a page anchor", async (t) => {
  const h = harness(t, `<model-response>${card("fresh").replace(preview("fresh"), "blob:https://gemini.google.com/preview")}</model-response>`);
  let anchorClicks = 0;
  h.window.HTMLAnchorElement.prototype.click = () => { anchorClicks += 1; };
  h.window.document.querySelector("button").addEventListener("click", () => {
    h.created(1, { url: "blob:https://gemini.google.com/original", referrer: "" });
    h.complete(1);
  });
  const result = await h.start();
  assert.equal(result.fullSizeCompleted, 1);
  assert.equal(anchorClicks, 0);
  assert.equal(h.directDownloads.length, 0);
});

test("legacy labels and hover-mounted native controls are supported", async (t) => {
  const h = harness(t, `<model-response>${card("hover", "")}</model-response>`);
  h.window.document.querySelector("single-image").addEventListener("mouseover", () => {
    const button = h.window.document.createElement("button");
    button.setAttribute("aria-label", "Download full size image");
    button.addEventListener("click", () => { h.created(2); h.complete(2); });
    h.window.document.querySelector("generated-image").append(button);
  }, { once: true });
  const result = await h.start();
  assert.equal(result.fullSizeCompleted, 1);
});

test("a missing native control fails without borrowing another image's button or saving a preview", async (t) => {
  const h = harness(t, `<model-response>${card("missing", "")}${card("available")}</model-response>`);
  let clicked = 0;
  h.window.document.querySelector("button").addEventListener("click", () => {
    clicked += 1;
    h.created(1);
    h.complete(1);
  });
  const result = await h.start();
  assert.equal(clicked, 1);
  assert.equal(result.fullSizeCompleted, 1);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /No preview was saved/);
  assert.equal(result.complete, false);
  assert.equal(h.directDownloads.length, 0);
});

test("download start timeout stops the batch without downgrading remaining images", async (t) => {
  const h = harness(t, `<model-response>${card("slow")}${card("next")}</model-response>`);
  let clicked = 0;
  h.window.document.querySelectorAll("button").forEach((button) => button.addEventListener("click", () => { clicked += 1; }));
  const resultPromise = h.start();
  await until(() => clicked === 1);
  h.fireTimeout(60000);
  const result = await resultPromise;
  assert.equal(clicked, 1);
  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 1);
  assert.match(result.error, /Allow multiple downloads/);
  assert.equal(h.directDownloads.length, 0);
  assert.equal(h.timers.size, 0);
  h.created(99);
  assert.equal(h.suggestions[0], undefined, "Late downloads are not renamed after timeout");
  const nextBatch = await h.start();
  assert.equal(nextBatch.ok, false);
  assert.match(nextBatch.error, /Wait one minute/);
  assert.equal(h.directDownloads.length, 0);
  assert.equal(clicked, 1);
});

test("completion timeout does not count the file as saved or click the next image", async (t) => {
  const h = harness(t, `<model-response>${card("slow")}${card("next")}</model-response>`);
  let clicked = 0;
  h.window.document.querySelectorAll("button").forEach((button) => button.addEventListener("click", () => { clicked += 1; }));
  const resultPromise = h.start();
  await until(() => clicked === 1);
  h.created(1);
  h.fireTimeout(180000);
  const result = await resultPromise;
  assert.equal(clicked, 1);
  assert.equal(result.fullSizeCompleted, 0);
  assert.match(result.error, /not finished/);
});

test("interrupted full-size files are reported and the next image can still succeed", async (t) => {
  const h = harness(t, `<model-response>${card("broken")}${card("good")}</model-response>`);
  const buttons = h.window.document.querySelectorAll("button");
  buttons[0].addEventListener("click", () => { h.created(1); h.interrupt(1); });
  buttons[1].addEventListener("click", () => { h.created(2); h.complete(2); });
  const result = await h.start();
  assert.equal(result.fullSizeCompleted, 1);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /NETWORK_FAILED/);
  assert.equal(h.directDownloads.length, 0);
});

test("unrelated, old, and extension downloads are never renamed or counted", async (t) => {
  const h = harness(t, `<model-response>${card("one")}</model-response>`);
  let clicked = false;
  h.window.document.querySelector("button").addEventListener("click", () => { clicked = true; });
  const resultPromise = h.start();
  await until(() => clicked);
  h.created(11, { referrer: "https://example.com/" });
  h.created(12, { byExtensionId: "other-extension" });
  h.created(13, { startTime: "2020-01-01T00:00:00.000Z" });
  h.created(14, { url: preview("one"), filename: "preview.jpg" });
  h.created(15, { url: "https://example.com/image.png" });
  h.created(16, { incognito: true });
  assert.ok(h.suggestions.every((value) => value === undefined));
  h.complete(11);
  h.created(20);
  h.complete(20);
  assert.equal((await resultPromise).fullSizeCompleted, 1);
  assert.match(h.suggestions.at(-1).filename, /gemini-image-001\.png$/);
});

test("native filename matching also supports alternate Google download paths", async (t) => {
  const h = harness(t, `<model-response>${card("one")}</model-response>`);
  h.window.document.querySelector("button").addEventListener("click", () => {
    h.created(1, { url: "https://lh3.googleusercontent.com/other/original", mime: "application/octet-stream", filename: "Gemini_Generated_Image_xyz.jpeg" });
    h.complete(1);
  });
  assert.equal((await h.start()).fullSizeCompleted, 1);
  assert.match(h.suggestions[0].filename, /\.jpg$/);
});

test("HTML error responses are not reported as full-size images", async (t) => {
  const h = harness(t, `<model-response>${card("error")}</model-response>`);
  h.window.document.querySelector("button").addEventListener("click", () => {
    h.created(1, { mime: "text/html", filename: "login.html" });
    h.complete(1);
  });
  const result = await h.start();
  assert.equal(result.ok, false);
  assert.match(result.error, /not a supported image/);
  assert.equal(h.suggestions[0], undefined);
});

test("concurrent batches cannot assign one Gemini download to two images", async (t) => {
  const h = harness(t, `<model-response>${card("one")}</model-response>`);
  const other = h.page(`<model-response>${card("two")}</model-response>`);
  let clicked = false;
  let otherClicks = 0;
  h.window.document.querySelector("button").addEventListener("click", () => { clicked = true; });
  other.window.document.querySelector("button").addEventListener("click", () => { otherClicks += 1; });
  const firstPromise = h.start();
  await until(() => clicked);
  const second = await other.start();
  assert.equal(second.ok, false);
  assert.match(second.error, /Another Gemini/);
  assert.equal(otherClicks, 0);
  h.created(1);
  h.complete(1);
  assert.equal((await firstPromise).fullSizeCompleted, 1);
});

test("a closed connection releases the full-size download watcher", async (t) => {
  const h = harness(t, `<model-response>${card("one")}</model-response>`);
  let clicked = false;
  h.window.document.querySelector("button").addEventListener("click", () => { clicked = true; });
  const resultPromise = h.start();
  await until(() => clicked);
  h.connections[0].worker.disconnect();
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.match(result.error, /connection closed/);
  assert.equal(h.timers.size, 0);
  h.created(1);
  assert.equal(h.suggestions[0], undefined);
});

test("background duplicates do not hide the native control of the actual img", async (t) => {
  const h = harness(t, `<model-response><div style="background-image: url('${preview("one")}')">${card("one")}${card("two")}</div></model-response>`);
  h.window.document.querySelectorAll("button").forEach((button, index) => button.addEventListener("click", () => {
    h.created(index + 1); h.complete(index + 1);
  }));
  const result = await h.start();
  assert.equal(result.found, 2);
  assert.equal(result.fullSizeCompleted, 2);
});

test("Gemini uploads still download once using the largest exposed source, excluding avatars", async (t) => {
  const h = harness(t, `<user-query>
    <img width="24" height="24" src="https://lh3.googleusercontent.com/a/avatar=s64">
    <a href="https://example.com/upload.png"><img src="https://example.com/small.png" srcset="https://example.com/small.png 200w, https://example.com/original.png 2000w"></a>
    </user-query>`);
  const result = await h.start();
  assert.equal(result.found, 1);
  assert.equal(result.started, 1);
  assert.equal(h.directDownloads[0].url, "https://example.com/original.png");
  assert.match(h.directDownloads[0].filename, /Gemini Images\/.*gemini-image-001\.png$/);
  assert.equal(h.connections.length, 0);
});

test("ChatGPT direct downloads, filenames, filtering, and duplicate injection still work", async (t) => {
  const h = harness(t, `<main>
    <img src="https://example.com/logo.png" alt="logo" width="24" height="24">
    <img src="https://files.oaiusercontent.com/file-one.png?sig=keep">
    <img src="https://files.oaiusercontent.com/file-one.png?sig=keep">
    </main>`, "https://chatgpt.com/c/test");
  h.window.eval(contentSource);
  const result = await h.start();
  assert.equal(result.found, 1);
  assert.equal(result.started, 1);
  assert.equal(h.directDownloads.length, 1);
  assert.equal(h.directDownloads[0].url, "https://files.oaiusercontent.com/file-one.png?sig=keep");
  assert.match(h.directDownloads[0].filename, /^GPT Images\/.*gpt-image-001\.png$/);
  assert.equal(h.runtime.onMessage.listeners.size, 1);
});

test("direct Chrome download errors are still surfaced", async (t) => {
  const h = harness(t, '<main><img src="https://files.oaiusercontent.com/file-one.png"></main>', "https://chatgpt.com/c/test");
  h.downloads.download = (options, callback) => {
    h.backgroundRuntime.lastError = { message: "Download permission denied" };
    callback();
    delete h.backgroundRuntime.lastError;
  };
  const result = await h.start();
  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 1);
  assert.match(result.error, /permission denied/);
});

test("popup routes Gemini requests and displays full-size results", async (t) => {
  const dom = new JSDOM('<button id="download"></button><p id="status"></p>', { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  let request;
  dom.window.chrome = {
    tabs: {
      query: async () => [{ id: 17, url: GEMINI }],
      sendMessage: async (tabId, message) => {
        request = { tabId, message };
        return { ok: true, started: 2, failed: [], status: "Saved 2 full-size images." };
      }
    }
  };
  dom.window.eval(popupSource);
  dom.window.document.querySelector("button").click();
  await until(() => dom.window.document.querySelector("#status").textContent === "Saved 2 full-size images.");
  assert.equal(request.tabId, 17);
  assert.equal(request.message.type, "GPT_IMAGE_DOWNLOADER_START");
  assert.equal(dom.window.document.querySelector("button").disabled, false);
});

test("only the active ChatGPT conversation is scanned, excluding cached hidden threads and library tiles", async (t) => {
  const h = harness(t, `<main hidden><article data-message-author-role="assistant"><img src="https://files.oaiusercontent.com/file-old.png"></article></main>
    <main><div data-conversation-id="old"><img src="https://files.oaiusercontent.com/file-other.png"></div>
      <article data-message-author-role="assistant"><img src="https://files.oaiusercontent.com/file-current.png"></article>
      <img src="https://files.oaiusercontent.com/file-library.png"></main>`, "https://chatgpt.com/c/current");
  const result = await h.start();
  assert.equal(result.found, 1);
  assert.equal(h.directDownloads[0].url, "https://files.oaiusercontent.com/file-current.png");
});

test("switching conversations waits for old DOM replacement and ignores persistent header images", async (t) => {
  const h = harness(t, `<header><img src="https://example.com/avatar.png"></header><main><img src="https://files.oaiusercontent.com/file-old.png"></main>`, "https://chatgpt.com/c/old");
  h.window.history.pushState({}, "", "/c/new");
  const promise = h.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.directDownloads.length, 0);
  h.window.document.querySelector("main").innerHTML = '<img src="https://files.oaiusercontent.com/file-new.png">';
  const result = await promise;
  assert.equal(result.found, 1);
  assert.equal(h.directDownloads[0].url, "https://files.oaiusercontent.com/file-new.png");
});

test("switching conversations cancels a queued direct batch before the second image", async (t) => {
  const h = harness(t, '<main><img src="https://files.oaiusercontent.com/file-one.png"><img src="https://files.oaiusercontent.com/file-two.png"></main>', "https://chatgpt.com/c/one");
  const download = h.downloads.download;
  h.downloads.download = (options, callback) => {
    download(options, callback);
    h.window.history.pushState({}, "", "/c/two");
  };
  const result = await h.start();
  assert.equal(result.ok, false);
  assert.match(result.error, /conversation changed/);
  assert.equal(h.directDownloads.length, 1);
  assert.equal(result.started, 1);
});

test("navigation during a native download disconnects its watcher and never downloads the next image", async (t) => {
  const h = harness(t, `<model-response>${card("one")}${card("two")}</model-response>`);
  let clicks = 0;
  h.window.document.querySelectorAll("button").forEach((button) => button.addEventListener("click", () => { clicks += 1; }));
  const promise = h.start();
  await until(() => clicks === 1);
  h.window.history.pushState({}, "", "/app/another");
  h.window.dispatchEvent(new h.window.PopStateEvent("popstate"));
  const result = await promise;
  assert.equal(result.ok, false);
  assert.match(result.error, /conversation changed/);
  assert.equal(clicks, 1);
  assert.equal(h.directDownloads.length, 0);
  await until(() => h.timers.size === 0);
});

test("auto-scroll visits virtualized images from top to bottom once and restores the original position", async (t) => {
  const h = harness(t, '<main style="overflow-y: auto"><article data-message-author-role="assistant"></article></main>', "https://chatgpt.com/c/scroll");
  const main = h.window.document.querySelector("main");
  let top = 900;
  const visits = [];
  Object.defineProperties(main, {
    clientHeight: { get: () => 400 },
    scrollHeight: { get: () => 1600 },
    scrollTop: {
      get: () => top,
      set(value) {
        top = value;
        visits.push(value);
        const id = value < 400 ? "first" : value < 800 ? "second" : "third";
        main.firstElementChild.innerHTML = `<img src="https://files.oaiusercontent.com/file-${id}.png">`;
      }
    }
  });
  main.scrollTop = 900;
  const result = await h.start();
  assert.equal(result.found, 3);
  assert.deepEqual(h.directDownloads.map((item) => item.url), ["first", "second", "third"].map((id) => `https://files.oaiusercontent.com/file-${id}.png`));
  assert.ok(visits.includes(0));
  assert.ok(visits.includes(1200));
  assert.equal(top, 900);
});

test("scrolling waits for a visible lazy image to load before downloading it", async (t) => {
  const h = harness(t, '<main><img src="https://files.oaiusercontent.com/file-lazy.png"></main>', "https://chatgpt.com/c/lazy");
  const img = h.window.document.querySelector("img");
  let loaded = false;
  Object.defineProperty(img, "complete", { get: () => loaded });
  img.getBoundingClientRect = () => ({ top: 10, bottom: 200, width: 512, height: 512 });
  const download = h.downloads.download;
  h.downloads.download = (options, callback) => { assert.equal(loaded, true); download(options, callback); };
  const promise = h.start();
  await new Promise((resolve) => setTimeout(resolve, 15));
  loaded = true;
  assert.equal((await promise).started, 1);
});

test("a replaced installation removes its old listener and keeps an accessible icon-only button", async (t) => {
  const h = harness(t, '<main></main>', "https://chatgpt.com/c/test");
  h.window.__gptImageDownloaderVersion = "previous";
  h.window.eval(contentSource);
  assert.equal(h.runtime.onMessage.listeners.size, 1);
  const button = h.window.document.getElementById("gpt-image-downloader-root").shadowRoot.querySelector("button");
  assert.equal(button.textContent.trim(), "");
  assert.equal(button.getAttribute("aria-label"), "Download full conversation (scroll from top)");
  assert.ok(button.querySelector("svg"));
});


test("a recycled Gemini image node is re-scanned instead of downloading the wrong native image", async (t) => {
  const h = harness(t, `<model-response>${card("old")}</model-response>`);
  const img = h.window.document.querySelector("img");
  let recycled = false;
  img.scrollIntoView = () => {
    if (!recycled) { recycled = true; img.src = preview("new"); }
  };
  const clicks = [];
  h.window.document.querySelector("button").addEventListener("click", () => {
    clicks.push(img.src);
    h.created(1); h.complete(1);
  });
  const result = await h.start();
  assert.equal(result.found, 1);
  assert.equal(result.fullSizeCompleted, 1);
  assert.deepEqual(clicks, [preview("new")]);
  assert.equal(h.directDownloads.length, 0);
});

test("source-less complete=true placeholders wait beyond the former eight-second deadline", async (t) => {
  const h = harness(t, '<main><img></main>', "https://chatgpt.com/c/delayed");
  const img = h.window.document.querySelector("img");
  let loaded = false;
  let polls = 0;
  Object.defineProperties(img, {
    complete: { get: () => true },
    naturalWidth: { get: () => loaded ? 1024 : 0 },
    naturalHeight: { get: () => loaded ? 1024 : 0 }
  });
  const timeout = h.window.setTimeout;
  h.window.setTimeout = (fn, ms) => {
    if (ms === 200 && !loaded && ++polls === 70) {
      img.src = "https://files.oaiusercontent.com/file-late.png";
      loaded = true;
    }
    return timeout(fn, ms);
  };
  const result = await h.start();
  assert.equal(result.started, 1);
  assert.equal(polls, 70);
  assert.equal(h.directDownloads[0].url, "https://files.oaiusercontent.com/file-late.png");
});

test("a visible Gemini card without an img keeps its scan position until its image mounts", async (t) => {
  const h = harness(t, '<model-response><generated-image></generated-image></model-response>');
  const cardElement = h.window.document.querySelector("generated-image");
  let polls = 0;
  const timeout = h.window.setTimeout;
  h.window.setTimeout = (fn, ms) => {
    if (ms === 200 && ++polls === 35) {
      cardElement.innerHTML = `<single-image><img src="${preview("mounted")}"></single-image><download-generated-image-button><button></button></download-generated-image-button>`;
      cardElement.querySelector("button").addEventListener("click", () => { h.created(1); h.complete(1); });
    }
    return timeout(fn, ms);
  };
  const result = await h.start();
  assert.equal(result.fullSizeCompleted, 1);
  assert.equal(h.directDownloads.length, 0);
});

test("decoding must finish before a loaded image is downloaded", async (t) => {
  const h = harness(t, '<main><img src="https://files.oaiusercontent.com/file-decode.png"></main>', "https://chatgpt.com/c/decode");
  let decodeStarted = false;
  let finishDecode;
  h.window.document.querySelector("img").decode = () => {
    decodeStarted = true;
    return new Promise((resolve) => { finishDecode = resolve; });
  };
  const pending = h.start();
  await until(() => decodeStarted);
  assert.equal(h.directDownloads.length, 0);
  finishDecode();
  assert.equal((await pending).started, 1);
});

test("broken images stop the scan with an explicit failure instead of silently scrolling past", async (t) => {
  const h = harness(t, '<main><img src="https://files.oaiusercontent.com/file-broken.png"></main>', "https://chatgpt.com/c/broken");
  Object.defineProperty(h.window.document.querySelector("img"), "naturalWidth", { get: () => 0 });
  const result = await h.start();
  assert.equal(result.ok, false);
  assert.match(result.error, /still loading after 60 seconds/);
  assert.equal(h.directDownloads.length, 0);
});

test("every Gemini image waits for its own disabled full-size control without falling back", async (t) => {
  const h = harness(t, `<model-response>${card("first")}${card("second", '<download-generated-image-button><button disabled></button></download-generated-image-button>')}</model-response>`);
  const buttons = h.window.document.querySelectorAll("button");
  let firstCompleted = false;
  let polls = 0;
  buttons[0].addEventListener("click", () => { h.created(1); h.complete(1); firstCompleted = true; });
  buttons[1].addEventListener("click", () => { h.created(2); h.complete(2); });
  const timeout = h.window.setTimeout;
  h.window.setTimeout = (fn, ms) => {
    if (ms === 200 && firstCompleted && ++polls === 45) buttons[1].disabled = false;
    return timeout(fn, ms);
  };
  const result = await h.start();
  assert.equal(result.fullSizeCompleted, 2);
  assert.equal(result.complete, true);
  assert.equal(h.directDownloads.length, 0);
});

test("scrolling down holds the next section until its delayed image has loaded", async (t) => {
  const h = harness(t, '<main style="overflow-y: auto"><article data-message-author-role="assistant"><img src="https://files.oaiusercontent.com/file-first.png"></article></main>', "https://chatgpt.com/c/slow-scroll");
  const main = h.window.document.querySelector("main");
  let top = 0;
  let secondMounted = false;
  let loaded = false;
  let polls = 0;
  let second;
  Object.defineProperties(main, {
    clientHeight: { get: () => 400 },
    scrollHeight: { get: () => 1000 },
    scrollTop: {
      get: () => top,
      set(value) {
        if (secondMounted && !loaded) assert.ok(value <= 200, "Must not scroll past the pending image");
        top = value;
        if (value >= 200 && !secondMounted) {
          main.firstElementChild.innerHTML = '<img>';
          second = main.querySelector("img");
          Object.defineProperties(second, {
            naturalWidth: { get: () => loaded ? 512 : 0 },
            naturalHeight: { get: () => loaded ? 512 : 0 }
          });
          secondMounted = true;
        }
      }
    }
  });
  const timeout = h.window.setTimeout;
  h.window.setTimeout = (fn, ms) => {
    if (ms === 200 && secondMounted && !loaded && ++polls === 70) {
      second.src = "https://files.oaiusercontent.com/file-second.png";
      loaded = true;
    }
    return timeout(fn, ms);
  };
  const result = await h.start();
  assert.equal(result.started, 2);
  assert.equal(polls, 70);
  assert.deepEqual(h.directDownloads.map((x) => x.url), ["first", "second"].map((id) => `https://files.oaiusercontent.com/file-${id}.png`));
});

test("Gemini saves observed originals when later native downloads never start", async (t) => {
  const h = harness(t, `<model-response>${card('one')}${card('two')}${card('three')}</model-response>`);
  const clicks = [];
  h.window.document.querySelectorAll('download-generated-image-button button').forEach((button, i) => {
    button.onclick = () => clicks.push(i);
  });
  const pending = h.start();
  await until(() => clicks.length === 1);
  h.created(1, { url: 'https://lh3.googleusercontent.com/rd-gg/first=s0-d-I', filename: 'watermarked_img_1.jpg', mime: 'image/jpeg' });
  h.complete(1);
  for (let i = 2; i <= 3; i++) {
    await until(() => clicks.length === i);
    const details = { requestId: String(i), tabId: 1, url: `https://lh3.googleusercontent.com/rd-gg/original-${i}=s0-d-I?alr=yes` };
    h.webRequest.onBeforeRequest.emit(details);
    h.webRequest.onHeadersReceived.emit({ ...details, statusCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/jpeg' }] });
    h.webRequest.onCompleted.emit(details);
    h.fireTimeout(2000);
    assert.equal(h.directDownloads.at(-1).url, details.url);
    assert.match(h.directDownloads.at(-1).filename, new RegExp(`image-00${i}\\.jpg$`));
    assert.equal(clicks.length, i, 'Wait for this file to finish before clicking the next');
    h.complete(1000 + h.directDownloads.length);
  }
  const result = await pending;
  assert.equal(result.fullSizeCompleted, 3);
  assert.equal(result.complete, true);
  assert.equal(h.timers.size, 0);
});

test("Gemini fallback ignores previews, redirect text, other tabs, and requests begun before the job", async (t) => {
  const h = harness(t, `<model-response>${card('one')}</model-response>`);
  const original = { requestId: 'old', tabId: 1, url: 'https://lh3.googleusercontent.com/rd-gg/original=s0-d-I' };
  h.webRequest.onBeforeRequest.emit(original);
  let clicked = false;
  h.window.document.querySelector('download-generated-image-button button').onclick = () => { clicked = true; };
  const pending = h.start();
  await until(() => clicked);
  for (const details of [original, {...original, requestId:'other', tabId:2}, {...original, requestId:'preview', url:preview('one')}, {...original, requestId:'text'}]) {
    if (details.requestId !== 'old') h.webRequest.onBeforeRequest.emit(details);
    h.webRequest.onHeadersReceived.emit({ ...details, statusCode:200, responseHeaders:[{name:'content-type',value:details.requestId === 'text' ? 'text/plain' : 'image/jpeg'}] });
    h.webRequest.onCompleted.emit(details);
  }
  assert.equal(h.directDownloads.length, 0);
  assert.ok(![...h.timers.values()].some(timer => timer.ms === 2000));
  h.created(1); h.complete(1);
  assert.equal((await pending).fullSizeCompleted, 1);
});

test("ChatGPT waits for a generated-image card with no img and a zero-area lazy img", async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><button data-testid="generated-image-preview"></button></article></main>', 'https://chatgpt.com/c/lazy-card');
  const button = h.window.document.querySelector('[data-testid=generated-image-preview]');
  const timeout = h.window.setTimeout.bind(h.window);
  let polls = 0;
  h.window.setTimeout = (fn, ms) => {
    if (ms === 200) {
      polls++;
      if (polls === 30) {
        const img = h.window.document.createElement('img');
        img.getBoundingClientRect = () => ({top:0,bottom:0,height:0,width:0});
        button.appendChild(img);
      }
      if (polls === 70) button.querySelector('img').src = 'https://files.oaiusercontent.com/file-late.png';
    }
    return timeout(fn, ms);
  };
  const result = await h.start();
  assert.equal(result.started, 1);
  assert.ok(polls >= 70);
  assert.match(h.directDownloads[0].url, /file-late/);
});

test("ChatGPT rescans images mounted during a download before leaving the section", async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><img src="https://files.oaiusercontent.com/file-first.png"></article></main>', 'https://chatgpt.com/c/rescan');
  const download = h.downloads.download;
  h.downloads.download = (options, callback) => {
    if (!h.directDownloads.length) {
      const img = h.window.document.createElement('img');
      img.src = 'https://files.oaiusercontent.com/file-late.png';
      h.window.document.querySelector('article').appendChild(img);
    }
    download(options, callback);
  };
  const result = await h.start();
  assert.equal(result.started, 2);
  assert.match(h.directDownloads[1].url, /file-late/);
});

test("ChatGPT blob images use extension downloads instead of repeated page clicks", async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><img src="blob:https://chatgpt.com/one"><img src="blob:https://chatgpt.com/two"></article></main>', 'https://chatgpt.com/c/blobs');
  let anchors = 0;
  h.window.HTMLAnchorElement.prototype.click = () => anchors++;
  h.window.fetch = async () => ({ok:true, blob:async () => new h.window.Blob(['image-bytes'], {type:'image/webp'})});
  const result = await h.start();
  assert.equal(result.started, 2);
  assert.equal(anchors, 0);
  assert.ok(h.directDownloads.every(d => d.url.startsWith('data:image/webp;base64,')));
  assert.ok(h.directDownloads.every(d => d.filename.startsWith('GPT Images/') && d.filename.endsWith('.webp')));
});

test('ChatGPT holds dark decorative placeholders until the real image mounts', async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><div class="rounded-xl" aria-hidden="true" style="width:400px; height:400px; background-color:rgb(35,35,35)"></div></article></main>', 'https://chatgpt.com/c/dark');
  const tile = h.window.document.querySelector('.rounded-xl');
  const timeout = h.window.setTimeout.bind(h.window);
  let polls = 0;
  h.window.setTimeout = (fn, ms) => {
    if (ms === 200 && ++polls === 100) {
      tile.removeAttribute('aria-hidden');
      tile.innerHTML = '<img src="https://files.oaiusercontent.com/file-loaded.png">';
    }
    return timeout(fn, ms);
  };
  assert.equal((await h.start()).started, 1);
  assert.ok(polls >= 100);
});

test('a loading status inside an image tile is not treated as a finished error', async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><div data-web-image-tile><div role="status">Loading image</div></div></article></main>', 'https://chatgpt.com/c/status');
  const tile = h.window.document.querySelector('[data-web-image-tile]');
  const timeout = h.window.setTimeout.bind(h.window);
  let polls = 0;
  h.window.setTimeout = (fn, ms) => {
    if (ms === 200 && ++polls === 100) tile.innerHTML = '<img src="https://files.oaiusercontent.com/file-loaded.png">';
    return timeout(fn, ms);
  };
  assert.equal((await h.start()).started, 1);
  assert.ok(polls >= 100);
});

test('hidden-tab batches use worker polling and restore discardability without activating a tab', async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><div data-web-image-tile><span role="status">Loading</span></div></article></main>', 'https://chatgpt.com/c/background');
  Object.defineProperty(h.window.document, 'visibilityState', {get:()=> 'hidden'});
  let polls = 0;
  const send = h.runtime.sendMessage;
  h.runtime.sendMessage = message => {
    if (message.type === 'GPT_IMAGE_DOWNLOADER_WAIT' && ++polls === 90) {
      h.window.document.querySelector('[data-web-image-tile]').innerHTML = '<img src="https://files.oaiusercontent.com/file-background.png">';
    }
    return send(message);
  };
  const result = await h.start();
  assert.equal(result.started, 1);
  assert.ok(polls >= 90);
  assert.deepEqual(h.tabUpdates, [{id:1,autoDiscardable:false},{id:1,autoDiscardable:true}]);
  assert.equal(h.timers.size, 0);
});

test('failed batches restore a tab whose automatic discarding was already disabled', async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><div data-web-image-tile></div></article></main>', 'https://chatgpt.com/c/timeout');
  h.tabStates.get(1).autoDiscardable = false;
  assert.equal((await h.start()).ok, false);
  assert.deepEqual(h.tabUpdates, [{id:1,autoDiscardable:false},{id:1,autoDiscardable:false}]);
  assert.equal(h.timers.size, 0);
});


test('reloading the source tab releases its background lease', async (t) => {
  const h = harness(t, '<main></main>', 'https://chatgpt.com/c/reload');
  await h.runtime.sendMessage({type:'GPT_IMAGE_DOWNLOADER_BATCH_BEGIN', id:'reload-job'});
  assert.equal(h.tabStates.get(1).autoDiscardable, false);
  h.tabs.onUpdated.emit(1, {status:'loading'});
  await until(()=>h.tabStates.get(1).autoDiscardable === true);
  assert.equal(h.timers.size, 0);
});

test('invalidated runtime reports refresh instructions and tolerates broken listener cleanup', async (t) => {
  const h = harness(t, '<main><img src="https://files.oaiusercontent.com/file-one.png"></main>', 'https://chatgpt.com/c/reload');
  h.runtime.sendMessage = async () => { throw new Error('Extension context invalidated.'); };
  h.runtime.onMessage.removeListener = () => { throw new Error('Extension context invalidated.'); };
  const result = await h.start();
  assert.equal(result.ok, false);
  assert.match(result.error, /Refresh this conversation tab/);
  assert.doesNotMatch(result.error, /context invalidated/);
  assert.equal(h.window.__gptImageDownloaderInstalled, false);
  assert.equal(h.directDownloads.length, 0);
  assert.doesNotThrow(()=>h.window.__gptImageDownloaderCleanup());
});

test('reinjection survives a cleanup function left by an invalidated version', async (t) => {
  const h = harness(t, '<main><img src="https://files.oaiusercontent.com/file-one.png"></main>', 'https://chatgpt.com/c/reinject');
  h.window.__gptImageDownloaderCleanup();
  h.window.__gptImageDownloaderVersion = 'old';
  h.window.__gptImageDownloaderCleanup = () => { throw new Error('Extension context invalidated.'); };
  assert.doesNotThrow(()=>h.window.eval(contentSource));
  assert.equal(h.runtime.onMessage.listeners.size, 1);
  assert.equal((await h.start()).started, 1);
});

test('runtime loss during Gemini download settles the batch even if port disconnect throws', async (t) => {
  const h = harness(t, `<model-response>${card('reload')}</model-response>`);
  let clicked = false;
  h.window.document.querySelector('download-generated-image-button button').onclick=()=>{clicked=true;};
  const resultPromise=h.start();
  await until(()=>clicked);
  const connection=h.connections[0];
  const disconnect=connection.client.disconnect;
  connection.client.disconnect=()=>{throw new Error('Extension context invalidated.');};
  h.runtime.id=undefined;
  connection.client.onDisconnect.emit();
  const result=await resultPromise;
  connection.client.disconnect=disconnect;
  disconnect();
  assert.equal(result.ok,false);
  assert.match(result.error,/Refresh this conversation tab/);
});

test('loaded mode downloads mounted ready images offscreen without scrolling or waiting on placeholders', async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><img id="ready" src="https://files.oaiusercontent.com/file-ready.png"><img id="pending"><div data-web-image-tile><span role="status">Loading</span></div></article></main>', 'https://chatgpt.com/c/loaded');
  h.window.document.querySelector('#ready').getBoundingClientRect=()=>({top:-1000,bottom:-500,width:512,height:500});
  let scrollWrites=0;
  Object.defineProperty(h.window.document.documentElement,'scrollTop',{get:()=>400,set:()=>scrollWrites++});
  h.window.HTMLElement.prototype.scrollIntoView=()=>scrollWrites++;
  const result=await h.start('loaded');
  assert.equal(result.started,1);
  assert.equal(result.complete,true);
  assert.equal(scrollWrites,0);
  assert.match(h.directDownloads[0].url,/file-ready/);
});

test('loaded mode returns an empty result without waiting for images to appear', async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><div data-web-image-tile>Loading</div></article></main>', 'https://chatgpt.com/c/empty');
  const result=await h.start('loaded');
  assert.equal(result.ok,false);
  assert.match(result.error,/No loaded images/);
  assert.equal(h.directDownloads.length,0);
});

test('loaded mode preserves Gemini originals without scrolling into view', async (t) => {
  const h = harness(t, `<model-response>${card('ready')}</model-response>`);
  let scrolls=0;
  h.window.HTMLElement.prototype.scrollIntoView=()=>scrolls++;
  h.window.document.querySelector('download-generated-image-button button').onclick=()=>{h.created(1);h.complete(1);};
  const result=await h.start('loaded');
  assert.equal(result.fullSizeCompleted,1);
  assert.equal(scrolls,0);
});

test('floating dock exposes two named icon actions and loaded action starts the no-scroll mode', async (t) => {
  const h = harness(t, '<main><article data-testid="conversation-turn-1"><img src="https://files.oaiusercontent.com/file-ready.png"><div data-web-image-tile>Loading</div></article></main>', 'https://chatgpt.com/c/dock');
  const shadow=h.window.document.getElementById('gpt-image-downloader-root').shadowRoot;
  const buttons=shadow.querySelectorAll('button');
  assert.equal(buttons.length,2);
  assert.match(buttons[0].getAttribute('aria-label'),/full conversation/);
  assert.match(buttons[1].getAttribute('aria-label'),/loaded images/);
  assert.ok([...buttons].every(b=>b.querySelector('svg') && !b.textContent.trim()));
  buttons[1].click();
  assert.ok([...buttons].every(b=>b.disabled));
  await until(()=>h.directDownloads.length===1 && !buttons[1].disabled);
  assert.ok([...buttons].every(b=>!b.disabled));
});
