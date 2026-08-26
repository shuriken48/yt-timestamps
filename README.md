# YouTube Comment Timestamps

A [Violentmonkey](https://violentmonkey.github.io/) userscript for YouTube watch pages.

If a video already has chapters (from the description or YouTube’s chapter data), the script opens YouTube’s native **Chapters** panel on the right and does nothing else.

If it does not, the script scans comments for timestamp lists, keeps the comment with the most timestamps, merges unique times from the others, and shows a panel at the top of the related-videos column. Click a row to seek. The panel stays hidden when no timestamp list is found.

Current script version: **1.3.1**.

## Install

1. Install [Violentmonkey](https://violentmonkey.github.io/) (Chrome, Firefox, Edge, or Safari).
2. Open Violentmonkey → **+** → **Create a new script**.
3. Replace the editor contents with `yt-comment-timestamps.user.js` and save.
4. Open a YouTube watch page and reload.

To update later, paste the new file over the existing script in Violentmonkey. The `@version` header is the source of truth.

## What it does

- **Native chapters first.** Description timestamps or YouTube chapter markers → native Chapters engagement panel; no comment scan and no custom panel.
- **Comment timestamps otherwise.** Top comments are fetched through YouTube’s own watch API (no API key). A comment counts as a list if it has at least two timestamps. Scrolling the comments section loads more comments into the panel as they appear.
- **Merge.** Longest list wins (likes, then description length, as tie-breakers). Other comments add times that are not already covered. If two times are the same or within a few seconds, the longest list keeps its entry; otherwise the earlier time is kept.
- **UI.** Dark/light follows YouTube. Entries added from other comments are marked `+`. Filter and **Copy** are in the panel header.

## Configuration

There is no settings UI. Limits live at the top of `yt-comment-timestamps.user.js`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `MIN_TIMESTAMPS` | `2` | Minimum times in a comment (or description) to treat it as a list |
| `MAX_PAGES` | `12` | Comment pages to fetch |
| `MAX_COMMENTS` | `240` | Comment cap |
| `DEDUPE_SECONDS` | `5` | Times this close are treated as the same event |

The script matches `youtube.com` watch pages, injects into the content script world, and uses no grants.

## Files

- `yt-comment-timestamps.user.js` — the userscript (only runtime file)

## License

MIT. See [LICENSE](LICENSE).
