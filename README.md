# GPT & Gemini Image Downloader

A Chrome extension that adds a one-click batch image downloader to ChatGPT and Gemini conversations.

## Install

1. Open `chrome://extensions`.
2. Enable `Developer mode`.
3. Click `Load unpacked`.
4. Select this folder: `gpt-image-downloader` (the folder containing `manifest.json`).

## Use

1. Open a conversation on `chatgpt.com`, `chat.openai.com`, or `gemini.google.com`.
2. Scroll through the conversation so the images you want are loaded on the page.
3. Click the floating `Download all images` button, or click the extension icon and then `Download conversation images`.

ChatGPT images are saved under `Downloads/GPT Images/YYYY-MM-DD_HH-mm-ss/`.
Gemini images are saved under `Downloads/Gemini Images/YYYY-MM-DD_HH-mm-ss/` with names such as `gemini-image-001.png`.
Blob/data images use a page download and are saved directly in your browser's default download folder.

After updating the unpacked extension, click the extension reload icon in `chrome://extensions`, then refresh your open ChatGPT and Gemini tabs. If Chrome requests access to Gemini or its image host, allow it to enable Gemini downloads.

## Notes

- This extension collects images currently present on the page, including generated images and uploaded images in conversation messages. It does not scan other conversations or automatically load older messages. In long conversations, scroll through the page first; if the site removes older messages as you scroll, download those sections in separate batches.
- The extension filters out small UI images, avatars, logos, and SVG icons.
- The downloader uses image URLs exposed by the page, preferring the largest available `srcset` image. Gemini's separate full-size download may provide higher resolution than its conversation preview.
- Signed image URLs can expire, so run the downloader from the open conversation where the images are visible. Keep Gemini signed in while downloading its images.
- The success message counts downloads started. Check Chrome's Downloads page for completed or interrupted transfers.

## Development checks

Run `npm ci` followed by `npm test` to check Gemini/ChatGPT image collection, filtering, filenames, popup routing, and download errors. These checks use simulated conversation pages; no account or real image downloads are required. Dependencies are only for tests; the unpacked extension needs no build step.
