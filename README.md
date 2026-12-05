# GPT & Gemini Image Downloader

A Chrome extension that adds a one-click batch image downloader to ChatGPT and Gemini conversations.

## Install

1. Open `chrome://extensions`.
2. Enable `Developer mode`.
3. Click `Load unpacked`.
4. Select this folder (the folder containing `manifest.json`).

## Use

1. Open a conversation on `chatgpt.com`, `chat.openai.com`, or `gemini.google.com`.
2. Click the floating image-download icon, or click the extension icon and then `Download conversation images`.
3. Keep the conversation open while the extension scrolls to the top, waits for images to load, and works down through the conversation. It restores your scroll position after a successful scan. A loading timeout leaves the problem section in view. Switching conversations stops the remaining downloads; files already started may still finish.

For Gemini-generated images, the batch waits for **each image** and its **Download full size** control, then waits for the original file to finish before moving on. It never substitutes a smaller conversation preview. If a control remains unavailable, that image is reported as a failure. If Gemini fetches the original but Chrome does not start its page download, the extension saves that exact original URL through Chrome’s downloads API. It only observes full-size image responses requested by the active batch’s tab; it never guesses a larger preview URL. If neither path starts within 60 seconds, or a started original does not finish within three minutes, the batch stops with an error.

Chrome may allow the first Gemini page download and block subsequent ones; the original-URL fallback handles that case without changing your site settings. Keep the tab open, run only one Gemini batch at a time, and avoid manual Gemini downloads during it. After a start timeout, wait one minute before retrying; a late original may still finish with Gemini's own filename.

ChatGPT images are saved under `Downloads/GPT Images/YYYY-MM-DD_HH-mm-ss/`.
Gemini images are saved under `Downloads/Gemini Images/YYYY-MM-DD_HH-mm-ss/` with names such as `gemini-image-001.png`.
Gemini full-size files keep their actual image format, even if the chat preview uses a different format. ChatGPT blob images are transferred without re-encoding to the extension and saved through Chrome’s downloads API, so repeated page-download restrictions do not silently suppress them. Blob transfers above 32 MB report an error and require an individual download.

After updating the unpacked extension, click the extension reload icon in `chrome://extensions`, then refresh your open ChatGPT and Gemini tabs. Version 1.9 adds the `webRequest` permission to observe Gemini’s original image responses. Reload the extension and refresh both sites so the updated background worker and page script run together.

## Notes

- The extension scans the active conversation, including generated images and uploaded images in its messages. It excludes hidden cached conversations and stops on navigation. It downloads as it scrolls, so images need not all remain mounted in the page at once. Scrolling pauses for visible image cards (including cards without an `img` yet), loading indicators, real image sources, nonzero dimensions, and image decoding. Zero-area lazy images use their card’s bounds. Each section is checked again after its downloads before scrolling onward. A source-less `img` is not considered loaded even when its `complete` property is true. A section that remains unready for 60 seconds stops the scan with an error instead of being silently skipped. Very long conversations can require another run. Each run deduplicates images; separate runs can save another copy.
- The extension filters out small UI images, avatars, logos, and SVG icons.
- Gemini full-size downloads use its native control and keep the original format without resizing or re-encoding. Missing controls and interrupted downloads are reported as failures; no preview files are saved for generated images.
- ChatGPT images, Gemini uploads, and other inline images use image URLs exposed by the page, preferring the largest available `srcset` image.
- Signed image URLs can expire, so run the downloader from the open conversation where the images are visible. Keep Gemini signed in while downloading its images.
- Gemini full-size successes count files that finished downloading. For other images, the message counts downloads started; check Chrome's Downloads page for completed or interrupted transfers.

## Development checks

Run `npm ci` followed by `npm test` to check conversation switching, hidden cached threads, automatic scrolling through virtualized images, lazy loading, Gemini full-size sequencing, delayed controls, observed-original fallback after blocked native downloads, rejection of preview fallbacks, download completion and failures, file formats, popup routing, and ChatGPT blob downloads. These checks use simulated conversation pages and Chrome download events; no account or real image downloads are required. Dependencies are only for tests; the unpacked extension needs no build step.

For a live check after reloading the extension and refreshing Gemini, open a conversation with at least two generated images, run the batch, and compare each file's pixel dimensions with a manual **Download full size** of the same image. Confirm full-size successes match the manual originals. If native downloading is unavailable, confirm the result reports the failure and saves no previews. With a slow connection, confirm scrolling waits for each newly visible image before proceeding. Switch to another ChatGPT conversation during a batch and confirm no further images from the old conversation are queued. Live checks require a connected, signed-in browser; the automated tests simulate the site DOM and download events.
