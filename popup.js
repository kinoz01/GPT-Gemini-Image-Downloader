const downloadButton = document.getElementById("download");
const statusElement = document.getElementById("status");

downloadButton.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Looking for images...");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== "number") {
      throw new Error("No active tab found.");
    }

    if (!isSupportedConversationUrl(tab.url || "")) {
      throw new Error("Open a ChatGPT or Gemini conversation tab first.");
    }

    let response = await sendStartMessage(tab.id);
    if (!response) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"]
      });
      response = await sendStartMessage(tab.id);
    }

    if (!response || !response.ok) {
      throw new Error(response?.error || "No images were downloaded.");
    }

    const failed = response.failed?.length || 0;
    setStatus(response.status || `Started ${response.started} download${response.started === 1 ? "" : "s"}${failed ? `; ${failed} failed` : ""}.`);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setStatus(/extension context invalidated/i.test(message)
      ? "The extension was reloaded. Refresh the conversation tab and reopen this popup, then try again."
      : message);
  } finally {
    setBusy(false);
  }
});

async function sendStartMessage(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, {
      type: "GPT_IMAGE_DOWNLOADER_START"
    });
  } catch {
    return null;
  }
}

function isSupportedConversationUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" &&
      ["chatgpt.com", "chat.openai.com", "gemini.google.com"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function setBusy(isBusy) {
  downloadButton.disabled = isBusy;
  downloadButton.textContent = isBusy ? "Downloading..." : "Download conversation images";
}

function setStatus(message) {
  statusElement.textContent = message;
}
