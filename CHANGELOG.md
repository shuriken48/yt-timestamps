# Changelog

## 1.3.17

- Close the sidebar Products panel from its X and keep it closed for the rest of the video.

## 1.3.16

- Keep the comment timestamps panel closed after its X. Keep a closed Chapters panel from being opened again.

## 1.3.15

- Keep the comment timestamps panel closed after its X. Stop rebuilding the right column while that panel is open.

## 1.3.14

- Remove the personal copyright line and idea credit from the userscript.

## 1.3.13

- Make the expanded comment timestamps panel fill the height of the right column on a wide window. The list scrolls inside it.
- Set `@namespace` to `yt-timestamps`.

## 1.3.12

- Leave the Transcript panel closed unless YouTube opens it, and keep it closed after its X. Open the Description panel only while Chapters are open.

## 1.3.11

- Open the comment timestamps panel minimized, and add a close button that keeps it closed for that video.

## 1.3.10

- Open the sidebar Description panel together with Chapters. Its top-right X closes that panel for the rest of the video and leaves Chapters open.

## 1.3.6

- Show the native Chapters panel again, and hide it when its Close button is clicked.

## 1.3.5

- Open Chapters with YouTube’s own control so the sidebar Close button hides the panel.

## 1.3.4

- Let the Chapters and Clips sidebar panels stay closed. The script no longer forces them open again after you close them.

## 1.3.3

- Open the native Chapters panel on the first visit to a watch page, including after clicking a video, instead of only after a full reload.

## 1.3.2

- Fix the panel not appearing when timestamps are spread across single-timestamp comments.
- Use native Chapters only when YouTube actually has a chapter list; otherwise fall back to comments.
- Replace live comment watching with a refresh button that re-reads comments already loaded on the page.

## 1.3.1

- Watch the comments section as you scroll and add newly loaded timestamps to the panel.
- When two times are the same or within a few seconds, keep the entry from the longest timestamp comment; otherwise keep the earlier one.

## 1.3.0

- Prefer YouTube’s native Chapters panel when the description or player already has chapters.
- Skip comment scanning and hide the custom panel in that case.

## 1.2.2

- Hide the custom panel entirely when no timestamp comments are found.

## 1.2.1

- Follow YouTube dark and light appearance.

## 1.2.0

- Place the panel at the top of the related-videos column (fixed top-right fallback).

## 1.1.0

- Always-visible floating panel; more reliable comment fetch from the isolated script world.

## 1.0.0

- Initial userscript: merge timestamp lists from YouTube comments.
