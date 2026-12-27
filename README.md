# YouTube Comment Timestamps

A [Violentmonkey](https://violentmonkey.github.io/) userscript for YouTube watch pages.

If YouTube already has a real **Chapters** list, the script opens that panel on the right and does not scan comments. It also opens the sidebar **Description** panel. The Description X closes that card for the rest of the video and leaves Chapters open. The script does not open the Transcript panel. If YouTube opens it, its X closes it for the rest of the video.

Otherwise it collects timestamps from comments (including comments with only one time), merges them, and shows a panel at the top of the related-videos column. The panel opens minimized. Click a row to seek. After you load more comments, use the refresh button to add newly visible times. The panel stays hidden until at least two unique times are found, and its X closes it for the rest of that video.

Current script version: **1.3.17**.

## Install

1. Install [Violentmonkey](https://violentmonkey.github.io/) (Chrome, Firefox, Edge, or Safari).
2. Open Violentmonkey → **+** → **Create a new script**.
3. Replace the editor contents with `yt-comment-timestamps.user.js` and save.
4. Open a YouTube watch page and reload.

To update later, paste the new file over the existing script in Violentmonkey, then reload the YouTube tab. The `@version` header is the source of truth.

## What it does

- **Native chapters first.** If YouTube has a chapter list (3+ chapters), open the native Chapters panel and skip comments. The script waits until that video’s own watch data is loaded, so the panel opens when you click through to the video and not only after a reload. The sidebar Close button hides Chapters, and the script does not open it again. If the Chapters panel still does not open, it falls back to comments.
- **Description.** When Chapters open, the sidebar Description panel opens with them. Its top-right X closes that panel for the rest of the video and leaves Chapters open. The next video can show Description again. The Transcript panel is left to YouTube; its X closes it and the script does not open it again for that video.
- **Products.** If YouTube opens a Products panel in the right column, its X closes that panel for the rest of the video. The next video can show Products again.
- **Comment timestamps otherwise.** Top comments are fetched through YouTube’s own watch API (no API key). Every comment timestamp is collected; the panel appears minimized when at least two unique times are found. Expand it from the header. Its X closes it for the rest of the video. After you load more comments, use the refresh button in the panel to add them.
- **Merge.** The comment with the most timestamps is the base list. Other comments add times that are not already covered. If two times are the same or within a few seconds, the longest list keeps its entry; otherwise the earlier time is kept.
- **UI.** Dark/light follows YouTube. Entries added from other comments are marked `+`. The header has refresh, **Copy**, a chevron that expands or minimizes the list, and an X that closes the panel for the rest of the video. Expanded on a wide window, the panel fills the right column and the list scrolls inside it. Filter sits above the list.

## Configuration

There is no settings UI. Limits live at the top of `yt-comment-timestamps.user.js`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `MIN_TIMESTAMPS` | `2` | Minimum unique times before the custom panel is shown |
| `MIN_NATIVE_CHAPTERS` | `3` | Minimum YouTube chapters required to use the native panel |
| `MAX_PAGES` | `12` | Comment pages to fetch on first load |
| `MAX_COMMENTS` | `240` | Comment cap for the first fetch |
| `DEDUPE_SECONDS` | `5` | Times this close are treated as the same event |

The script matches `youtube.com` watch pages and injects into the content script world. Its `@namespace` is `yt-timestamps`.

## Files

- `yt-comment-timestamps.user.js` — the userscript (only runtime file)

## License

MIT. See [LICENSE](LICENSE).
