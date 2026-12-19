# ChatGPT Conversation Navigator

[简体中文](README.md) | [English](README.en.md)

A browser extension that adds a conversation navigator to the right side of ChatGPT, for Chrome and Chromium-based Microsoft Edge. Hover over the navigation ticks to reveal prompt summaries, click a prompt to jump to it, and follow the highlighted entry as you read. Includes a virtualized directory for long conversations, light and dark themes, keyboard navigation, history scanning, and automatic conversation switching.

**[Download the latest installation package](https://github.com/0Whisperos/chatgpt-toc/releases/latest/download/chatgpt-toc-navigator.zip)** · [All releases](https://github.com/0Whisperos/chatgpt-toc/releases)

## Features

- **Prompt directory**: Lists user prompts in conversation order. Hover to expand and click to jump.
- **Reading position highlighting**: Highlights the relevant prompt as you scroll, including while reading its answer.
- **Long conversation navigation** uses message IDs to find prompts and renders only rows near the visible part of the directory. You can keep reading and jumping while older entries load.
- **Automatic updates**: Refreshes when new prompts arrive or you switch conversations, displaying only the current branch.
- **Local processing**: Supports light and dark themes, collapsing, and keyboard controls. Chat content is processed within your browser.

## Installation

1. [Download the latest installation package](https://github.com/0Whisperos/chatgpt-toc/releases/latest/download/chatgpt-toc-navigator.zip), extract `chatgpt-toc-navigator.zip`, and locate the `dist` folder.
2. Open your browser's extension management page: `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the **`dist` folder containing `manifest.json`**.
5. Refresh an open ChatGPT page or open an existing conversation. The extension only runs on `https://chatgpt.com/`.

Keep the installation folder in place. To update, extract the new package into the same installation location, click the extension's reload button on the extension management page, and refresh ChatGPT.

The **Source code (zip / tar.gz)** archives generated automatically by GitHub Releases are source snapshots. They do not contain a built `dist` folder. For installation, download **`chatgpt-toc-navigator.zip`**. If you downloaded the source, follow the development instructions below to build `dist` first.

## Usage

- Hover over the ticks on the right to **view the directory**. Each row shows a summary. Hover over a row for more text.
- Click a prompt or a tick to **jump to a prompt**. The extension positions and highlights prompts already on the page. For prompts that have yet to render, it asks ChatGPT to load the target when possible and waits until the prompt is visible and stable. If you click several entries in succession, the last selection takes precedence.
- **Collapse**: Click **×** in the top-right corner of the directory. Click **≡** on the right to reopen it. The collapsed preference is saved locally.
- **Keyboard controls**: Focus **≡** and press **Enter** to open the directory. Use the up and down arrow keys, **Home**, or **End** to select an entry, **Enter** to jump, and **Escape** to collapse.
- **Narrow windows**: At widths of 760px or less, click **≡** to open the directory. Hover expansion is disabled to reduce obstruction.

### Loading older entries

1. If you see **目录尚未完整加载 (Directory not fully loaded)**, click **加载完整目录 (Load complete directory)**. Each page adds older prompts and updates the count. The extension tries to keep the first visible directory entry in place. Background loading leaves the conversation scroll position alone. You can click any available prompt to jump while loading continues.
2. If a request fails, a cursor repeats, you cancel, or the 60-second limit expires, the directory retains verified entries. Click **加载完整目录** again in the same conversation to resume from the available cursor. The extension may need to recheck the page that failed. Reloading the tab or switching conversations clears the in-memory index.
3. If the endpoint is unavailable, choose **滚动扫描 (Scan by scrolling)** manually. A scan scrolls the conversation from top to bottom for up to 60 seconds, collecting prompts as it goes. It tries to restore your reading position afterward. Scrolling manually to cancel preserves your new position. Entries already added to the directory survive an interrupted scan.

### Navigation, browser history and cancellation

- **Local positioning** first uses the rendered prompt or a matching coordinate in the page's virtual list. You can start reading as soon as the prompt aligns. The extension briefly checks for late changes, such as a long answer expanding above the target, and corrects the position if needed. If ChatGPT navigation is unavailable, it can estimate the position from nearby messages.
- **ChatGPT navigation** handles unmounted prompts with UUID message IDs when local coordinates cannot locate them, except the last prompt of a complete directory. The extension sets `message=<message ID>` in the current URL, preserves the path, other query parameters and fragment, then signals ChatGPT to load the target within the same page. If the prompt settles outside the viewport after loading, the extension makes at most one correction. This behavior depends on the current ChatGPT website and may change.
- **Browser history** gains an entry when the `message` parameter changes. Back returns to the previous URL. Keep the message ID in mind when copying or sharing the URL. Local positioning leaves the URL unchanged.
- To **stop a jump**, click **取消 (Cancel)**, press Escape, or click, scroll with the wheel, touch the conversation or use a page navigation key. If a jump and background loading are both in progress, Cancel stops the jump first. Click it again to stop loading. Canceling a jump ends the extension's wait and position corrections. Existing browser history entries remain, and ChatGPT may still finish loading or scrolling.

Local positioning has a five-second limit. After initiating ChatGPT navigation, the extension waits up to 15 seconds. If the site ignores the request, an edit replaces a message or the page identifiers change, the extension reports failure and offers a retry. **A complete directory means the prompts have been indexed.** ChatGPT may still need to fetch the surrounding conversation. Timing depends on the network, site version and answer length.

## Completeness and compatibility

The extension passively observes same-origin JSON responses for the current conversation from document startup. It leaves the site's request parameters and the responses delivered to the site unchanged. It recognizes the `mapping` / `current_node` structure in `/backend-api/conversation/{id}`, including `/backend-api/f/conversation/{id}`, and extracts only the selected branch. Responses wrapped in a `conversation` or `data` field are also supported.

For `messages` and `page_info` responses from `/backend-api/conversations/{id}`, the extension keeps a verified index and `before` cursor in memory. It can also use pages ChatGPT fetches from `/backend-api/conversations/{id}/messages` when the cursor matches and the branch information is consistent. A partial window returned during navigation leaves the complete directory intact. The extension requests older pages only when you click **加载完整目录**. A usable cursor lets it skip fetching the latest page again.

If ChatGPT changes its endpoints, sends only part of the history, uses a different schema, or the extension misses the initial load, the directory can fall back to the page DOM. Unknown schemas leave the directory marked incomplete. On older pages without stable message IDs, a prompt may be hard to relocate once the virtual list removes its node.

The DOM adapter supports the newer `data-user-message-bubble` / `data-chatgpt-search-message-ids` attributes and the older `data-message-author-role` / `data-message-id` attributes. It scans only the currently visible conversation. Entries are deduplicated by message ID, so identical prompts remain separate entries.

A history scan is marked complete only after it reaches stable top and bottom boundaries and finds an explicit beginning marker. The newer `fallback-turn-0` attribute may be a local index and **is not accepted on its own as proof of complete history**. If completeness cannot be established, the directory remains marked incomplete even after all currently accessible history has been scanned.

The extension supports regular `/c/{id}` paths and conversation paths within projects. New conversations initially use a temporary directory built from visible prompts. The directory is hidden on the home page when no prompts are present. Other chat websites, read-only shared pages, and desktop clients are outside the supported scope.

The extension UI currently uses Chinese. Automated browser tests run in Chrome; Edge is compatible at the code level and still requires an actual installation check. See the [validation record, in Chinese](https://github.com/0Whisperos/chatgpt-toc/blob/main/VALIDATION.md) for testing details.

## Privacy and permissions

- Uses Manifest V3 and matches only `https://chatgpt.com/*`.
- The only additional permission is `storage`, used to save the collapsed preference.
- Load complete directory sends read-only requests to the same ChatGPT origin and can reuse the current conversation's request headers in memory for authentication. Chat content and request headers stay out of extension storage and are never sent to third parties.
- Keeps the current conversation index in memory and releases it when switching conversations.
- Inserts directory content as plain text and validates page-provided index data again in the isolated content script.

## Development

Requires Node.js 20.19+ or 22.12+. To get started:

```powershell
git clone https://github.com/0Whisperos/chatgpt-toc.git
cd chatgpt-toc
npm ci
npm run build
```

Once built, load the `dist` folder in the project root using the installation steps above. Other useful commands:

```powershell
npm test
npm run test:e2e
npm run test:extension
npm run test:native
npm run package
```

Build output is written to `dist/`. Packaging creates `chatgpt-toc-navigator.zip` in the project root. Playwright is included in the development dependencies. Browser tests use Chrome from its standard Windows installation location when available; otherwise they use Playwright Chromium, which can be installed with `npx playwright install chromium`. Set `TOC_CHROME_PATH` to use another browser executable, or `TOC_PLAYWRIGHT_PATH` to override the Playwright module path.

`test:extension` and `test:native` load the actual MV3 extension from `dist` into a temporary Chrome profile through Chrome's extension debugging interface. The former checks communication between the main and isolated worlds, persistence of the local preference, cursor retries and jumps during background loading. The latter simulates ChatGPT's message routing to test project URLs, delayed rendering, rapid clicks and cancellation. Rebuild after source changes before running these tests. The test browser is separate from your regular Chrome profile, and all page responses are supplied by local test data.

The source is organized into the page data bridge, branch parsing and indexing, DOM adaptation, directory UI, and navigation and scanning. Automated browser tests use local fixture conversations and do not edit real ChatGPT chats.
