// ==UserScript==
// @name         YouTube Comment Timestamps
// @namespace    yt-timestamps
// @version      1.3.17
// @description  Open native YouTube chapters when they exist; otherwise merge timestamps from comments, with a refresh button for newly loaded comments.
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @match        https://youtube.com/*
// @icon         https://www.youtube.com/favicon.ico
// @run-at       document-idle
// @inject-into  content
// @noframes
// @author       shuriken48
// @license      MIT
// @supportURL   https://github.com/shuriken48/yt-timestamps/issues
// @homepageURL  https://github.com/shuriken48/yt-timestamps
// @downloadURL  https://raw.githubusercontent.com/shuriken48/yt-timestamps/refs/heads/main/yt-comment-timestamps.user.js
// @updateURL    https://raw.githubusercontent.com/shuriken48/yt-timestamps/refs/heads/main/yt-comment-timestamps.user.js
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addStyle
// @connect      www.youtube.com
// @connect      youtube.com
// ==/UserScript==

// Implementation: Created with Grok Build (xAI)


(function () {
  'use strict';

  const INSTANCE = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  document.documentElement.dataset.ytctInstance = INSTANCE;

  function isCurrentInstance() {
    return document.documentElement.dataset.ytctInstance === INSTANCE;
  }

  const HOST_ID = 'yt-comment-timestamps-host';
  const MIN_TIMESTAMPS = 2;
  const MIN_NATIVE_CHAPTERS = 3;
  const MAX_PAGES = 12;
  const MAX_COMMENTS = 240;
  const DEDUPE_SECONDS = 5;
  const PAGE_DELAY_MS = 120;

  const root = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  let currentVideoId = null;
  let abortController = null;
  let timeRaf = 0;
  let lastActiveIndex = -1;
  let panelState = null;
  let hostEl = null;
  let parsedYtcfg = null;
  let panelVisible = false;
  let commentStore = new Map();
  let usingNativeChapters = false;
  let watchNextCache = null;
  let nativeLatchVideoId = null;
  let chaptersExpectedVideoId = null;
  let chaptersDismissedFor = null;
  let productsDismissedFor = null;
  let descriptionDismissedFor = null;
  let transcriptDismissedFor = null;
  let timestampsDismissedFor = null;
  let timestampsCollapsed = true;
  let navigationStartedAt = 0;
  let dataUpdatedForVideoId = null;
  let pageDataSeq = 0;
  let pageDataSeqAtNav = 0;
  let nativePursuitActive = false;
  let nativePursuitToken = 0;
  let progressRenderTimer = 0;
  let mountFrame = 0;

  const LINE_RE = /^\s*[[({]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])}]?\s*(?:[-–—:|·•.]\s*)?(.*)$/;
  const GLOBAL_TIME_RE = /(?:^|[\s[({])((?:\d{1,2}:)?\d{1,2}:\d{2})(?=$|[\s\])},.;\-–—:|])/g;
  const STOP_WORDS = new Set([
    'the', 'a', 'an', 'and', 'of', 'for', 'ft', 'feat', 'by', 'with', 'from',
    'update', 'reveal', 'announcement', 'new', 'unannounced', 'project', 'game',
    'games', 'live', 'trailer', 'world', 'premiere',
  ]);

  function getVideoId() {
    try {
      const url = new URL(location.href);
      const fromQuery = url.searchParams.get('v');
      if (fromQuery) return fromQuery;
      const path = url.pathname.match(/^\/(?:live|embed)\/([^/?]+)/);
      return path ? path[1] : null;
    } catch {
      return null;
    }
  }

  function isWatchPage() {
    return Boolean(getVideoId()) && !location.pathname.startsWith('/shorts');
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      if (!signal) return;
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true }
      );
    });
  }

  function parseBalancedObject(text, start) {
    let depth = 0;
    let inString = false;
    let quote = '';
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) inString = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = true;
        quote = ch;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return JSON.parse(text.slice(start, i + 1));
      }
    }
    throw new Error('Unbalanced JSON');
  }

  function parseInlineJson(varName) {
    const prefixes = [`var ${varName} = `, `window["${varName}"] = `, `${varName} = `];
    for (const script of document.getElementsByTagName('script')) {
      const text = script.textContent || '';
      for (const prefix of prefixes) {
        const idx = text.indexOf(prefix);
        if (idx === -1) continue;
        const start = text.indexOf('{', idx);
        if (start === -1) continue;
        try {
          return parseBalancedObject(text, start);
        } catch {
          /* keep looking */
        }
      }
    }
    return null;
  }

  function readPageYtcfg() {
    if (parsedYtcfg) return parsedYtcfg;
    const cfg = root.ytcfg;
    if (cfg && typeof cfg.get === 'function') {
      parsedYtcfg = {
        INNERTUBE_API_KEY: cfg.get('INNERTUBE_API_KEY'),
        INNERTUBE_CONTEXT: cfg.get('INNERTUBE_CONTEXT'),
        INNERTUBE_CLIENT_VERSION: cfg.get('INNERTUBE_CLIENT_VERSION'),
        INNERTUBE_CLIENT_NAME: cfg.get('INNERTUBE_CLIENT_NAME'),
      };
      return parsedYtcfg;
    }
    if (cfg?.data_) {
      parsedYtcfg = cfg.data_;
      return parsedYtcfg;
    }
    for (const script of document.getElementsByTagName('script')) {
      const text = script.textContent || '';
      const idx = text.indexOf('ytcfg.set(');
      if (idx === -1) continue;
      const start = text.indexOf('{', idx);
      if (start === -1) continue;
      try {
        parsedYtcfg = parseBalancedObject(text, start);
        return parsedYtcfg;
      } catch {
        /* keep looking */
      }
    }
    parsedYtcfg = {};
    return parsedYtcfg;
  }

  function ytcfgGet(key) {
    try {
      const cfg = root.ytcfg;
      if (cfg && typeof cfg.get === 'function') return cfg.get(key);
      if (cfg?.data_?.[key] != null) return cfg.data_[key];
    } catch {
      /* isolated world cannot see page ytcfg */
    }
    return readPageYtcfg()?.[key];
  }

  function getInnertubeConfig() {
    const context = ytcfgGet('INNERTUBE_CONTEXT');
    const clientVersion =
      ytcfgGet('INNERTUBE_CLIENT_VERSION') ||
      context?.client?.clientVersion ||
      '2.20260824.10.00';
    return {
      apiKey: ytcfgGet('INNERTUBE_API_KEY') || 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8',
      context: context || {
        client: {
          hl: document.documentElement.lang || 'en',
          clientName: ytcfgGet('INNERTUBE_CLIENT_NAME') || 'WEB',
          clientVersion,
        },
      },
      clientVersion,
    };
  }

  function getInitialData() {
    try {
      const live =
        document.querySelector('ytd-app')?.data ||
        document.querySelector('ytd-watch-flexy')?.data ||
        root.ytInitialData;
      if (live) return live;
    } catch {
      /* isolated world */
    }
    return parseInlineJson('ytInitialData');
  }

  function getVideoDuration() {
    const video = document.querySelector('video.html5-main-video, ytd-player video, video');
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      return video.duration;
    }
    try {
      const length = root.ytInitialPlayerResponse?.videoDetails?.lengthSeconds;
      if (length) return Number(length);
    } catch {
      /* isolated world */
    }
    const player = parseInlineJson('ytInitialPlayerResponse');
    const length = player?.videoDetails?.lengthSeconds;
    if (length) return Number(length);
    return Infinity;
  }

  const CHAPTER_PANEL_IDS = [
    'engagement-panel-macro-markers-description-chapters',
    'engagement-panel-macro-markers-auto-chapters',
  ];
  const TIMELINE_PANEL_ID = 'engagement-panel-timeline-view-consolidated';
  const DESCRIPTION_PANEL_ID = 'engagement-panel-structured-description';
  const TRANSCRIPT_PANEL_ID = 'engagement-panel-searchable-transcript';
  const MANAGED_PANEL_IDS = [...CHAPTER_PANEL_IDS, TIMELINE_PANEL_ID];

  function panelTag(renderer) {
    const ident = renderer?.panelIdentifier ?? renderer?.identifier ?? '';
    if (typeof ident === 'string') return ident;
    if (ident && typeof ident === 'object' && ident.tag) return String(ident.tag);
    return String(renderer?.targetId || '');
  }

  function videoIdFromData(data) {
    return data?.currentVideoEndpoint?.watchEndpoint?.videoId || null;
  }

  function getInitialDataForVideo(videoId) {
    const data = getInitialData();
    // Inline ytInitialData is from the last full load. During SPA navigation it
    // still describes the previous page, so a zero chapter count is not final.
    if (!data || videoIdFromData(data) !== videoId) return null;
    return data;
  }

  function currentWatchFlexy() {
    const flexy = document.querySelector('ytd-watch-flexy');
    if (!flexy) return null;
    const attr = flexy.getAttribute('video-id');
    if (attr && attr !== getVideoId()) return null;
    return flexy;
  }

  function watchDataReady(videoId) {
    const attr = document.querySelector('ytd-watch-flexy')?.getAttribute('video-id');
    if (attr === videoId && pageDataSeq > pageDataSeqAtNav) dataUpdatedForVideoId = videoId;
    if (attr && attr !== videoId) return false;
    if (!currentWatchFlexy()) return false;
    // Full load: the inline payload already belongs to this video.
    if (getInitialDataForVideo(videoId)) return true;
    // SPA: a page-data event has caught up with this watch page.
    return dataUpdatedForVideoId === videoId;
  }

  function navigationSettled(videoId) {
    if (watchDataReady(videoId)) return true;
    return Boolean(
      navigationStartedAt &&
        performance.now() - navigationStartedAt > 3000 &&
        currentWatchFlexy()
    );
  }

  function countNativeChapters(data) {
    if (!data) return 0;
    let count = 0;
    for (const panel of data.engagementPanels || []) {
      const renderer = panel.engagementPanelSectionListRenderer;
      const id = panelTag(renderer);
      if (!id.includes('macro-markers') || !id.includes('chapters')) continue;
      const items = renderer?.content?.macroMarkersListRenderer?.contents || [];
      count = Math.max(
        count,
        items.filter((item) => item.macroMarkersListItemRenderer).length
      );
    }
    const markers =
      data.playerOverlays?.playerOverlayRenderer?.decoratedPlayerBarRenderer?.decoratedPlayerBarRenderer
        ?.playerBar?.multiMarkersPlayerBarRenderer?.markersMap || [];
    for (const entry of markers) {
      const chapters = entry?.value?.chapters || entry?.chapters || [];
      if (Array.isArray(chapters)) count = Math.max(count, chapters.length);
    }
    return count;
  }

  function findChapterPanel(targetId) {
    const flexy = currentWatchFlexy();
    if (!flexy) return null;
    return (
      flexy.querySelector(`ytd-engagement-panel-section-list-renderer[target-id="${targetId}"]`) ||
      document.querySelector(`ytd-engagement-panel-section-list-renderer[target-id="${targetId}"]`)
    );
  }

  function isChaptersPanelOpen() {
    if (!currentWatchFlexy()) return false;
    for (const id of CHAPTER_PANEL_IDS) {
      const panel = findChapterPanel(id);
      if (!panel) continue;
      if (panel.getAttribute('visibility') !== 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') continue;
      if (panel.hasAttribute('hidden')) continue;
      const rect = panel.getBoundingClientRect();
      if (rect.width >= 48 && rect.height >= 48) return true;
    }
    const timeline = findChapterPanel(TIMELINE_PANEL_ID);
    if (!timeline) return false;
    if (timeline.getAttribute('visibility') !== 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') return false;
    if (timeline.hasAttribute('hidden')) return false;
    const rect = timeline.getBoundingClientRect();
    return rect.width >= 48 && rect.height >= 48;
  }

  function chaptersDismissed() {
    const videoId = getVideoId();
    return Boolean(videoId) && chaptersDismissedFor === videoId;
  }

  function dismissNativePanels() {
    const videoId = getVideoId();
    if (!videoId) return;
    chaptersDismissedFor = videoId;
    nativeLatchVideoId = videoId;
    if (chaptersExpectedVideoId === videoId) usingNativeChapters = true;
  }

  function isClosableSidebarPanel(panelId) {
    if (!panelId) return false;
    if (MANAGED_PANEL_IDS.includes(panelId)) return true;
    return /clip/i.test(panelId);
  }

  function descriptionPanels() {
    const all = [
      ...document.querySelectorAll(
        `ytd-engagement-panel-section-list-renderer[target-id="${DESCRIPTION_PANEL_ID}"]`
      ),
    ];
    const side = all.filter((panel) => panel.closest('#panels, #secondary, #secondary-inner'));
    return side.length ? side : all;
  }

  function descriptionDismissed() {
    const videoId = getVideoId();
    return Boolean(videoId) && descriptionDismissedFor === videoId;
  }

  function descriptionPanelLocked(panel) {
    return panel.style.getPropertyValue('display') === 'none';
  }

  let descriptionShowBurst = 0;
  let descriptionShownAt = 0;

  function descriptionWanted() {
    return isWatchPage()
      && !descriptionDismissed()
      && !chaptersDismissed()
      && (usingNativeChapters || nativePursuitActive);
  }

  // The card's data starts HIDDEN. Open it only while native Chapters are in
  // use. The visibility attribute is what displays the card; leaving the
  // Polymer property alone keeps Chapters from closing in response.
  function showDescriptionPanel() {
    if (!descriptionWanted()) return;
    const now = performance.now();
    if (now - descriptionShownAt < 50) {
      descriptionShowBurst += 1;
      if (descriptionShowBurst > 4) return;
    } else {
      descriptionShowBurst = 0;
    }
    descriptionShownAt = now;
    for (const panel of descriptionPanels()) {
      watchDescriptionPanel(panel);
      panel.style.removeProperty('display');
      panel.removeAttribute('hidden');
      if (panel.getAttribute('visibility') !== 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') {
        panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
      }
    }
  }

  // YouTube's hide command updates a different component, so the sidebar card
  // stays up. Hide this element, and only after its own X.
  function minimizeDescriptionPanel(panel) {
    const targets =
      panel?.getAttribute?.('target-id') === DESCRIPTION_PANEL_ID ? [panel] : descriptionPanels();
    for (const target of targets) {
      if (typeof target.hidePanel === 'function') {
        try {
          target.hidePanel();
        } catch (error) {
          /* The display lock below still removes the card. */
        }
      }
      target.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
      target.setAttribute('hidden', '');
      target.style.setProperty('display', 'none', 'important');
    }
  }

  const descriptionWatchers = new WeakMap();

  function watchDescriptionPanel(panel) {
    if (descriptionWatchers.has(panel)) return;
    const observer = new MutationObserver(() => {
      if (!descriptionWanted()) return;
      showDescriptionPanel();
    });
    observer.observe(panel, { attributes: true, attributeFilter: ['visibility', 'hidden', 'style'] });
    descriptionWatchers.set(panel, observer);
  }

  function syncDescriptionPanel() {
    if (!isWatchPage()) return;
    if (descriptionWanted()) {
      showDescriptionPanel();
      return;
    }
    if (!descriptionDismissed()) return;
    for (const panel of descriptionPanels()) {
      if (descriptionPanelLocked(panel)) continue;
      minimizeDescriptionPanel(panel);
    }
  }

  function releaseDescriptionPanel() {
    for (const panel of descriptionPanels()) {
      if (!descriptionPanelLocked(panel)) continue;
      panel.style.removeProperty('display');
      panel.removeAttribute('hidden');
    }
  }

  function transcriptDismissed() {
    const videoId = getVideoId();
    return Boolean(videoId) && transcriptDismissedFor === videoId;
  }

  function transcriptPanels() {
    return [
      ...document.querySelectorAll(
        `ytd-engagement-panel-section-list-renderer[target-id="${TRANSCRIPT_PANEL_ID}"]`
      ),
    ];
  }

  function hideTranscriptPanel(panel) {
    const targets =
      panel?.getAttribute?.('target-id') === TRANSCRIPT_PANEL_ID ? [panel] : transcriptPanels();
    for (const target of targets) {
      if (typeof target.hidePanel === 'function') {
        try {
          target.hidePanel();
        } catch (error) {
          /* The display lock below still removes the card. */
        }
      }
      target.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
      target.setAttribute('hidden', '');
      target.style.setProperty('display', 'none', 'important');
    }
  }

  function syncTranscriptPanel() {
    if (!transcriptDismissed()) return;
    for (const panel of transcriptPanels()) {
      if (panel.style.getPropertyValue('display') === 'none') continue;
      hideTranscriptPanel(panel);
    }
  }

  function releaseTranscriptPanel() {
    for (const panel of transcriptPanels()) {
      if (panel.style.getPropertyValue('display') !== 'none') continue;
      panel.style.removeProperty('display');
      panel.removeAttribute('hidden');
    }
  }

  function isTranscriptCloseClick(nodes) {
    let sawClose = false;
    for (const node of nodes) {
      if (!node || node.nodeType !== 1) continue;
      if (node.localName === 'ytd-engagement-panel-section-list-renderer') {
        const id = node.getAttribute('target-id') || '';
        if (id === TRANSCRIPT_PANEL_ID) return sawClose;
        return false;
      }
      if (isCloseControl(node)) sawClose = true;
    }
    return false;
  }

  function hidePanelElement(panel) {
    if (!panel) return;
    panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
    panel.setAttribute('hidden', '');
    panel.style.setProperty('display', 'none', 'important');
  }

  function hideManagedPanels() {
    for (const id of MANAGED_PANEL_IDS) {
      hidePanelElement(
        document.querySelector(`ytd-engagement-panel-section-list-renderer[target-id="${id}"]`)
      );
    }
  }

  function syncDismissedChapters() {
    if (!chaptersDismissed()) return;
    hideManagedPanels();
  }

  function isProductPanelId(panelId) {
    return typeof panelId === 'string' && panelId.startsWith('shopping_panel');
  }

  function productsDismissed() {
    const videoId = activeVideoId();
    return Boolean(videoId) && productsDismissedFor === videoId;
  }

  function productPanels() {
    return [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer[target-id]')].filter((panel) =>
      isProductPanelId(panel.getAttribute('target-id') || '')
    );
  }

  function hideProductPanels() {
    for (const panel of productPanels()) hidePanelElement(panel);
  }

  function syncProductPanels() {
    if (!productsDismissed()) return;
    for (const panel of productPanels()) {
      if (panel.style.getPropertyValue('display') === 'none') continue;
      hidePanelElement(panel);
    }
  }

  function releaseProductPanels() {
    if (productsDismissed()) return;
    for (const panel of productPanels()) {
      if (panel.style.getPropertyValue('display') !== 'none') continue;
      panel.style.removeProperty('display');
      panel.removeAttribute('hidden');
    }
  }

  function isProductCloseClick(nodes, panelId) {
    if (!isProductPanelId(panelId)) return false;
    if (nodes.some((node) => node?.nodeType === 1 && (node.localName || '').includes('chip'))) return false;
    if (nodes.some(isCloseControl)) return true;
    const inHeader = nodes.some((node) => node?.localName === 'ytd-engagement-panel-title-header-renderer');
    if (!inHeader) return false;
    return nodes.some(isHeaderButton) || nodes.some((node) => {
      if (!node || node.nodeType !== 1) return false;
      const label = `${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`;
      return /\bcollapse\b/i.test(label);
    });
  }

  function releaseManagedPanels() {
    const panels = document.querySelectorAll('ytd-engagement-panel-section-list-renderer[target-id]');
    for (const panel of panels) {
      if (!isClosableSidebarPanel(panel.getAttribute('target-id') || '')) continue;
      panel.style.removeProperty('display');
    }
  }

  function showChapterPanels() {
    if (chaptersDismissed()) return false;
    let shown = false;
    for (const id of CHAPTER_PANEL_IDS) {
      const panel = findChapterPanel(id);
      if (!panel) continue;
      panel.style.removeProperty('display');
      panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
      panel.removeAttribute('hidden');
      shown = true;
    }
    syncDescriptionPanel();
    return shown;
  }

  function eventPath(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    return path.length ? path : [event.target];
  }

  function clickedEngagementPanel(nodes) {
    for (const node of nodes) {
      if (node?.localName === 'ytd-engagement-panel-section-list-renderer') return node;
    }
    return null;
  }

  function isCloseControl(node) {
    if (!node || node.nodeType !== 1) return false;
    const label = `${node.getAttribute('aria-label') || ''} ${node.ariaLabel || ''} ${node.getAttribute('title') || ''}`;
    const icons = `${node.getAttribute('icon') || ''} ${node.getAttribute('icon-name') || ''}`
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean);
    return (
      node.id === 'visibility-button' ||
      node.id === 'close-button' ||
      icons.some((icon) => icon === 'close' || icon.endsWith(':close')) ||
      /\b(close|fermer)\b/i.test(label)
    );
  }

  function isHeaderButton(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.localName || '';
    return (
      tag === 'button' ||
      tag === 'yt-button-shape' ||
      tag === 'ytd-button-renderer' ||
      tag === 'yt-icon-button' ||
      tag === 'tp-yt-paper-icon-button' ||
      tag === 'yt-button-view-model' ||
      tag === 'button-view-model'
    );
  }

  function isDescriptionCloseTarget(node) {
    if (!node || node.nodeType !== 1) return false;
    const cls = typeof node.className === 'string' ? node.className : node.getAttribute('class') || '';
    if (cls.includes('ytVideoTitleHeaderViewModelHeaderButton')) return true;
    return isCloseControl(node);
  }

  function isDescriptionCloseClick(nodes) {
    let sawClose = false;
    for (const node of nodes) {
      if (!node || node.nodeType !== 1) continue;
      if (node.localName === 'ytd-engagement-panel-section-list-renderer') {
        return sawClose && node.getAttribute('target-id') === DESCRIPTION_PANEL_ID;
      }
      if (isDescriptionCloseTarget(node)) sawClose = true;
    }
    return false;
  }

  function onEngagementPanelClick(event) {
    const nodes = eventPath(event);
    if (nodes.some((node) => node?.id === HOST_ID)) return;
    const panel = clickedEngagementPanel(nodes);
    const panelId = panel?.getAttribute('target-id') || '';
    if (!panelId) return;
    const inChip = nodes.some((node) => node?.nodeType === 1 && (node.localName || '').includes('chip'));
    const explicitClose = nodes.some(isCloseControl);
    const headerButton =
      nodes.some(isHeaderButton) &&
      nodes.some((node) => node?.localName === 'ytd-engagement-panel-title-header-renderer');

    // The Products X is labeled "collapse" and YouTube's hide command often
    // misses the visible sidebar card. Hide every shopping panel for this video.
    if (event.isTrusted && isProductCloseClick(nodes, panelId)) {
      const videoId = activeVideoId();
      if (videoId) productsDismissedFor = videoId;
      hideProductPanels();
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (event.isTrusted && isTranscriptCloseClick(nodes)) {
      const videoId = getVideoId();
      if (videoId) transcriptDismissedFor = videoId;
      hideTranscriptPanel(panel);
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // Only a real click on the Description panel's own X. Leave the panel
    // alone until then so YouTube can show it.
    if (event.isTrusted && isDescriptionCloseClick(nodes)) {
      const videoId = getVideoId();
      if (videoId) descriptionDismissedFor = videoId;
      minimizeDescriptionPanel(panel);
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (!isClosableSidebarPanel(panelId)) return;
    if (!explicitClose && !(headerButton && !inChip)) return;
    dismissNativePanels();
    hideManagedPanels();
    if (!MANAGED_PANEL_IDS.includes(panelId)) hidePanelElement(panel);
    event.preventDefault();
    event.stopPropagation();
  }

  async function pursueNativeChapters(videoId, signal) {
    const marks = [0, 250, 700, 1400, 2500, 4000, 6000, 8500];
    let elapsed = 0;
    for (const mark of marks) {
      if (mark > elapsed) await sleep(mark - elapsed, signal);
      elapsed = mark;
      if (getVideoId() !== videoId) return false;
      if (chaptersDismissedFor === videoId) return true;
      if (!watchDataReady(videoId)) continue;
      showChapterPanels();
      if (!isChaptersPanelOpen()) continue;
      await sleep(350, signal);
      if (getVideoId() !== videoId) return false;
      if (chaptersDismissedFor === videoId) return true;
      if (isChaptersPanelOpen()) return true;
    }
    return chaptersDismissedFor === videoId || isChaptersPanelOpen();
  }

  function noteNativeOpen(videoId) {
    if (getVideoId() !== videoId || !isChaptersPanelOpen()) return false;
    const already = nativeLatchVideoId === videoId;
    usingNativeChapters = true;
    nativeLatchVideoId = videoId;
    chaptersExpectedVideoId = videoId;
    hidePanel();
    if (!already) console.info('[yt-comment-timestamps] using native chapters');
    return true;
  }

  function parseCount(value) {
    if (value == null || value === '') return 0;
    const text = String(value).replace(/,/g, '').trim();
    const match = text.match(/^([\d.]+)\s*([KMB])?/i);
    if (!match) return parseInt(text, 10) || 0;
    const n = parseFloat(match[1]);
    const unit = (match[2] || '').toUpperCase();
    if (unit === 'K') return Math.round(n * 1e3);
    if (unit === 'M') return Math.round(n * 1e6);
    if (unit === 'B') return Math.round(n * 1e9);
    return Math.round(n);
  }

  function parseTimeToSeconds(text) {
    const match = String(text).trim().match(/^(\d{1,2}):(\d{1,2})(?::(\d{2}))?$/);
    if (!match) return null;
    let hours = 0;
    let minutes;
    let seconds;
    if (match[3] != null) {
      hours = Number(match[1]);
      minutes = Number(match[2]);
      seconds = Number(match[3]);
      if (minutes > 59 || seconds > 59) return null;
    } else {
      minutes = Number(match[1]);
      seconds = Number(match[2]);
      if (seconds > 59) return null;
    }
    if ([hours, minutes, seconds].some((n) => Number.isNaN(n))) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }

  function formatTime(totalSeconds, useHours) {
    const seconds = Math.max(0, Math.floor(totalSeconds));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    const mm = String(m).padStart(h > 0 || useHours ? 2 : 1, '0');
    const ss = String(s).padStart(2, '0');
    if (h > 0 || useHours) return `${h}:${mm}:${ss}`;
    return `${m}:${ss}`;
  }

  function cleanDescription(text) {
    return String(text || '')
      .replace(/^[-–—:|·•.,]+\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeDesc(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function descriptionTokens(text) {
    return new Set(
      normalizeDesc(text)
        .split(' ')
        .filter((word) => word.length > 2 && !STOP_WORDS.has(word))
    );
  }

  function editDistance(a, b) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > 2) return 99;
    const rows = a.length + 1;
    const cols = b.length + 1;
    const matrix = Array.from({ length: rows }, () => new Array(cols).fill(0));
    for (let i = 0; i < rows; i++) matrix[i][0] = i;
    for (let j = 0; j < cols; j++) matrix[0][j] = j;
    for (let i = 1; i < rows; i++) {
      for (let j = 1; j < cols; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        matrix[i][j] = Math.min(
          matrix[i - 1][j] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j - 1] + cost
        );
      }
    }
    return matrix[a.length][b.length];
  }

  function tokensOverlap(ta, tb) {
    for (const a of ta) {
      for (const b of tb) {
        if (a === b && a.length >= 4) return true;
        if (a.length >= 5 && b.length >= 5 && (a.includes(b) || b.includes(a))) return true;
        if (a.length >= 5 && b.length >= 5 && editDistance(a, b) <= 1) return true;
        if (a.length >= 8 && b.length >= 8 && editDistance(a, b) <= 2) return true;
      }
    }
    return false;
  }

  function descriptionsSimilar(a, b) {
    const na = normalizeDesc(a);
    const nb = normalizeDesc(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    if (na.includes(nb) || nb.includes(na)) return true;
    const ca = na.replace(/\s+/g, '');
    const cb = nb.replace(/\s+/g, '');
    if (Math.min(ca.length, cb.length) >= 5 && (ca.includes(cb) || cb.includes(ca))) return true;
    const ta = descriptionTokens(a);
    const tb = descriptionTokens(b);
    if (!ta.size || !tb.size) return false;
    if (tokensOverlap(ta, tb)) return true;
    let inter = 0;
    for (const word of ta) {
      if (tb.has(word)) inter += 1;
    }
    if (!inter) return false;
    const union = ta.size + tb.size - inter;
    return inter >= 2 || inter / union >= 0.34;
  }

  function isSameEvent(existing, candidate) {
    const delta = Math.abs(existing.seconds - candidate.seconds);
    if (delta <= DEDUPE_SECONDS) return true;
    return delta <= 80 && descriptionsSimilar(existing.description, candidate.description);
  }

  function parseTimestampEntries(text) {
    if (!text) return [];
    const duration = getVideoDuration();
    const seen = new Set();
    const entries = [];

    function add(timeText, description) {
      const seconds = parseTimeToSeconds(timeText);
      if (seconds == null || seconds < 0) return;
      if (Number.isFinite(duration) && seconds > duration + 1.5) return;
      if (seen.has(seconds)) return;
      seen.add(seconds);
      entries.push({
        seconds,
        time: timeText,
        description: cleanDescription(description),
      });
    }

    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const match = line.match(LINE_RE);
      if (!match) continue;
      add(match[1], match[2]);
    }

    if (entries.length >= MIN_TIMESTAMPS) return entries;

    entries.length = 0;
    seen.clear();
    const matches = [...String(text).matchAll(GLOBAL_TIME_RE)];
    for (let i = 0; i < matches.length; i++) {
      const timeText = matches[i][1];
      const start = matches[i].index + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
      add(timeText, text.slice(start, end));
    }
    return entries;
  }

  function normalizeEntityComment(payload) {
    const properties = payload?.properties || {};
    const content = properties.content;
    const text =
      (content && typeof content === 'object' ? content.content : content) || '';
    const toolbar = payload?.toolbar || {};
    return {
      id: properties.commentId || '',
      author: payload?.author?.displayName || properties.authorButtonA11y || 'Unknown',
      text: String(text),
      likes: parseCount(toolbar.likeCountNotliked || toolbar.likeCountLiked || 0),
    };
  }

  function runsToText(runs) {
    if (!Array.isArray(runs)) return '';
    return runs.map((run) => run.text || '').join('');
  }

  function normalizeLegacyComment(renderer) {
    return {
      id: renderer.commentId || '',
      author: renderer.authorText?.simpleText || renderer.authorText?.runs?.[0]?.text || 'Unknown',
      text: runsToText(renderer.contentText?.runs) || renderer.contentText?.simpleText || '',
      likes: parseCount(renderer.voteCount?.simpleText || renderer.voteCount?.runs?.[0]?.text || 0),
    };
  }

  function findContinuationToken(node, depth = 0) {
    if (!node || depth > 12) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findContinuationToken(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (typeof node !== 'object') return null;
    const direct = node.continuationCommand?.token;
    if (direct) return direct;
    const nested =
      node.continuationEndpoint?.continuationCommand?.token ||
      node.nextContinuationData?.continuation ||
      node.reloadContinuationData?.continuation;
    if (nested) return nested;
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        const found = findContinuationToken(value, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function findCommentsContinuation(data) {
    if (!data) return null;
    const contents =
      data.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
    for (const content of contents) {
      const inner = content?.itemSectionRenderer?.contents || [];
      for (const item of inner) {
        const token =
          item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (token) return token;
      }
      const continuations = content?.itemSectionRenderer?.continuations;
      if (continuations?.[0]) {
        return (
          continuations[0].nextContinuationData?.continuation ||
          continuations[0].reloadContinuationData?.continuation ||
          null
        );
      }
    }

    for (const panel of data.engagementPanels || []) {
      const renderer = panel.engagementPanelSectionListRenderer;
      if (!renderer) continue;
      const ident = renderer.panelIdentifier;
      if (ident && ident !== 'engagement-panel-comments-section') continue;
      const token = findContinuationToken(renderer.content || renderer);
      if (token) return token;
    }
    return null;
  }

  async function innertubeNext({ continuation, videoId, signal }) {
    const { apiKey, context, clientVersion } = getInnertubeConfig();
    const url = `https://www.youtube.com/youtubei/v1/next?key=${encodeURIComponent(apiKey)}&prettyPrint=false`;
    const body = { context };
    if (continuation) body.continuation = continuation;
    if (videoId) body.videoId = videoId;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': '1',
        'X-YouTube-Client-Version': clientVersion || '',
      },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      signal,
    });
    if (!response.ok) throw new Error(`Comment request failed (${response.status})`);
    return response.json();
  }

  function loadWatchNext(videoId, signal) {
    if (watchNextCache?.videoId === videoId) return watchNextCache.promise;
    const promise = innertubeNext({ videoId, signal }).catch((error) => {
      if (watchNextCache?.promise === promise) watchNextCache = null;
      throw error;
    });
    watchNextCache = { videoId, promise };
    return promise;
  }

  async function shouldUseNativeChapters(videoId, signal) {
    const freshCount = () => {
      const data = getInitialDataForVideo(videoId);
      if (!data) return null;
      return countNativeChapters(data);
    };
    if (freshCount() >= MIN_NATIVE_CHAPTERS) return true;

    try {
      const next = await loadWatchNext(videoId, signal);
      if (getVideoId() !== videoId) return false;
      if (countNativeChapters(next) >= MIN_NATIVE_CHAPTERS) return true;
      if (next?.engagementPanels) return false;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      console.warn('[yt-comment-timestamps] chapter lookup failed', error);
    }

    for (let i = 0; i < 10; i++) {
      if (freshCount() >= MIN_NATIVE_CHAPTERS) return true;
      const flexy = currentWatchFlexy();
      const rendered = flexy?.querySelectorAll('ytd-macro-markers-list-item-renderer').length || 0;
      if (rendered >= MIN_NATIVE_CHAPTERS) return true;
      if (freshCount() === 0) return false;
      await sleep(200, signal);
    }
    return false;
  }

  function extractCommentsPage(data) {
    const comments = [];
    const seen = new Set();

    function push(comment) {
      if (!comment?.text) return;
      const key = comment.id || `${comment.author}:${comment.text.slice(0, 48)}`;
      if (seen.has(key)) return;
      seen.add(key);
      comments.push(comment);
    }

    for (const mutation of data?.frameworkUpdates?.entityBatchUpdate?.mutations || []) {
      const payload = mutation?.payload?.commentEntityPayload;
      if (payload) push(normalizeEntityComment(payload));
    }

    let nextToken = null;
    const endpoints = data?.onResponseReceivedEndpoints || data?.onResponseReceivedActions || [];
    for (const endpoint of endpoints) {
      const command =
        endpoint.reloadContinuationItemsCommand || endpoint.appendContinuationItemsAction || {};
      for (const item of command.continuationItems || []) {
        const legacy = item.commentThreadRenderer?.comment?.commentRenderer;
        if (legacy) push(normalizeLegacyComment(legacy));
        const renderer = item.commentRenderer;
        if (renderer) push(normalizeLegacyComment(renderer));
        const continuation = item.continuationItemRenderer;
        if (continuation) {
          nextToken =
            continuation.continuationEndpoint?.continuationCommand?.token ||
            continuation.button?.buttonRenderer?.command?.continuationCommand?.token ||
            nextToken;
        }
      }
    }

    return { comments, nextToken };
  }

  function commentKey(comment) {
    return comment.id || `${comment.author}:${(comment.text || '').slice(0, 80)}`;
  }

  function scrapeDomComments() {
    const threads = document.querySelectorAll(
      'ytd-comments ytd-comment-thread-renderer, ytd-item-section-renderer#sections ytd-comment-thread-renderer'
    );
    const comments = [];
    threads.forEach((thread) => {
      const replies = thread.querySelector('#replies');
      const textEl = [...thread.querySelectorAll('#content-text, yt-attributed-string#content-text')].find(
        (el) => !replies || !replies.contains(el)
      );
      const authorEl = thread.querySelector('#author-text, a#author-text, #author-comment-badge, a[href^="/@"]');
      const text = textEl?.textContent?.trim() || '';
      if (!text) return;
      const href = thread.querySelector('a[href*="lc="]')?.getAttribute('href') || '';
      const lc = href.match(/[?&]lc=([^&]+)/);
      comments.push({
        id: (lc && decodeURIComponent(lc[1])) || thread.getAttribute('id') || '',
        author: authorEl?.textContent?.trim() || 'Unknown',
        text,
        likes: parseCount(
          thread.querySelector('#vote-count-middle, #vote-count-left')?.textContent || 0
        ),
      });
    });
    return comments;
  }

  function ingestComments(comments) {
    let added = 0;
    for (const comment of comments) {
      if (!comment?.text) continue;
      const key = commentKey(comment);
      if (commentStore.has(key)) continue;
      commentStore.set(key, comment);
      added += 1;
    }
    return added;
  }

  function activeVideoId() {
    return getVideoId()
      || currentVideoId
      || document.querySelector('ytd-watch-flexy')?.getAttribute('video-id')
      || '';
  }

  function timestampsDismissed() {
    const videoId = activeVideoId();
    if (!videoId) return false;
    return timestampsDismissedFor === videoId
      || document.documentElement.getAttribute('data-ytct-dismissed') === videoId;
  }

  function dismissTimestamps() {
    const videoId = activeVideoId();
    if (videoId) {
      timestampsDismissedFor = videoId;
      document.documentElement.setAttribute('data-ytct-dismissed', videoId);
    }
    abortController?.abort();
    hidePanel();
  }

  function enforceTimestampsClosed() {
    if (!timestampsDismissed()) return;
    panelVisible = false;
    if (!hostEl) return;
    if (!hostEl.hasAttribute('hidden')) hostEl.setAttribute('hidden', '');
    if (hostEl.hasAttribute('data-expanded')) hostEl.removeAttribute('data-expanded');
    if (hostEl.style.getPropertyValue('--ytct-pane-height')) {
      hostEl.style.removeProperty('--ytct-pane-height');
    }
  }

  function scheduleProgressRender(videoId) {
    if (timestampsDismissed()) return;
    if (progressRenderTimer) return;
    progressRenderTimer = setTimeout(() => {
      progressRenderTimer = 0;
      if (getVideoId() === videoId && !timestampsDismissed()) refreshPanelFromStore(videoId);
    }, 500);
  }

  function refreshPanelFromStore(videoId) {
    if (!isCurrentInstance()) return false;
    if (timestampsDismissed()) {
      enforceTimestampsClosed();
      return true;
    }
    if (usingNativeChapters || getVideoId() !== videoId) return false;
    const lists = buildTimestampLists([...commentStore.values()]);
    if (!lists.length) {
      hidePanel();
      return false;
    }
    const merged = mergeTimestampLists(lists);
    if (merged.entries.length < MIN_TIMESTAMPS) {
      hidePanel();
      return false;
    }
    const signature = `${merged.primary?.id || ''}:${merged.entries.length}:${merged.added}:${merged.entries.map((item) => item.seconds).join(',')}`;
    if (panelState?.signature === signature) return true;
    const host = ensureHost();
    renderList(host, merged, videoId);
    mountHost(host);
    if (panelState) panelState.signature = signature;
    return true;
  }

  function refreshFromVisibleComments(videoId) {
    if (usingNativeChapters || getVideoId() !== videoId) return;
    ingestComments(scrapeDomComments());
    refreshPanelFromStore(videoId);
  }

  async function waitForCommentsToken(videoId, signal) {
    const immediate = findCommentsContinuation(getInitialDataForVideo(videoId));
    if (immediate) return immediate;
    for (let i = 0; i < 8; i++) {
      await sleep(150, signal);
      const token = findCommentsContinuation(getInitialDataForVideo(videoId));
      if (token) return token;
    }
    const next = await loadWatchNext(videoId, signal);
    return findCommentsContinuation(next);
  }

  async function fetchComments(videoId, onProgress, signal) {
    const collected = [];
    const seen = new Set();
    let token = await waitForCommentsToken(videoId, signal);
    if (!token) return collected;

    for (let page = 0; page < MAX_PAGES && collected.length < MAX_COMMENTS; page++) {
      const data = await innertubeNext({ continuation: token, signal });
      const { comments, nextToken } = extractCommentsPage(data);
      for (const comment of comments) {
        const key = comment.id || `${comment.author}:${comment.text.slice(0, 48)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(comment);
      }
      onProgress?.(collected);
      token = nextToken;
      if (!token) break;
      await sleep(PAGE_DELAY_MS, signal);
    }
    return collected;
  }

  function buildTimestampLists(comments) {
    const lists = [];
    for (const comment of comments) {
      const timestamps = parseTimestampEntries(comment.text);
      if (!timestamps.length) continue;
      lists.push({
        id: comment.id,
        author: comment.author,
        likes: comment.likes,
        text: comment.text,
        timestamps,
        descriptionChars: timestamps.reduce((sum, item) => sum + item.description.length, 0),
      });
    }
    lists.sort((a, b) => {
      if (b.timestamps.length !== a.timestamps.length) {
        return b.timestamps.length - a.timestamps.length;
      }
      if (b.likes !== a.likes) return b.likes - a.likes;
      return b.descriptionChars - a.descriptionChars;
    });
    return lists;
  }

  function mergeTimestampLists(lists) {
    if (!lists.length) {
      return { entries: [], primary: null, extraSources: 0, added: 0 };
    }
    const primary = lists[0];
    const entries = primary.timestamps.map((item) => ({
      ...item,
      sourceAuthor: primary.author,
      sourceId: primary.id,
      merged: false,
    }));

    for (const list of lists.slice(1)) {
      for (const item of list.timestamps) {
        const existing = entries.find((entry) => isSameEvent(entry, item));
        if (existing) {
          if (
            (!existing.description || existing.description.length < 3) &&
            item.description.length > existing.description.length
          ) {
            existing.description = item.description;
          }
          continue;
        }
        entries.push({
          ...item,
          sourceAuthor: list.author,
          sourceId: list.id,
          merged: true,
        });
      }
    }

    const collapsed = collapseNearbyTimestamps(entries, primary.id);
    collapsed.sort((a, b) => a.seconds - b.seconds);
    const added = collapsed.filter((item) => item.merged).length;
    const remainingAuthors = new Set(
      collapsed.filter((item) => item.merged).map((item) => item.sourceAuthor)
    );
    return { entries: collapsed, primary, extraSources: remainingAuthors.size, added };
  }

  function isFromPrimary(entry, primaryId) {
    return Boolean(primaryId) && entry.sourceId === primaryId && !entry.merged;
  }

  function collapseNearbyTimestamps(entries, primaryId) {
    const sorted = [...entries].sort((a, b) => {
      if (a.seconds !== b.seconds) return a.seconds - b.seconds;
      return Number(a.merged) - Number(b.merged);
    });
    const kept = [];
    for (const item of sorted) {
      const index = kept.findIndex(
        (entry) => Math.abs(entry.seconds - item.seconds) <= DEDUPE_SECONDS
      );
      if (index === -1) {
        kept.push({ ...item });
        continue;
      }
      const current = kept[index];
      const currentPrimary = isFromPrimary(current, primaryId);
      const itemPrimary = isFromPrimary(item, primaryId);
      if (itemPrimary && !currentPrimary) {
        kept[index] = { ...item };
      } else if (!currentPrimary && !itemPrimary && item.seconds < current.seconds) {
        kept[index] = { ...item };
      }
    }
    return kept;
  }

  const THEME = {
    dark: {
      bg: '#212121',
      fg: '#f1f1f1',
      muted: '#aaaaaa',
      border: 'rgba(255,255,255,0.12)',
      chip: 'rgba(255,255,255,0.10)',
      hover: 'rgba(255,255,255,0.10)',
      link: '#3ea6ff',
    },
    light: {
      bg: '#ffffff',
      fg: '#0f0f0f',
      muted: '#606060',
      border: 'rgba(0,0,0,0.12)',
      chip: 'rgba(0,0,0,0.05)',
      hover: 'rgba(0,0,0,0.06)',
      link: '#065fd4',
    },
  };

  const YT_THEME_VARS = [
    '--yt-spec-text-primary',
    '--yt-spec-text-secondary',
    '--yt-spec-base-background',
    '--yt-spec-raised-background',
    '--yt-spec-10-percent-layer',
    '--yt-spec-badge-chip-background',
    '--yt-spec-call-to-action',
    '--yt-spec-additive-background',
    '--yt-sys-color-surface',
    '--yt-sys-color-on-surface',
    '--yt-sys-color-on-surface-variant',
  ];

  const CSS = `
    :host {
      display: block;
      color: var(--ytct-fg);
      font-family: "Roboto", "Arial", sans-serif;
      font-size: 14px;
      line-height: 1.4;
      color-scheme: dark;
    }
    :host([data-theme="light"]) { color-scheme: light; }
    :host([data-theme="dark"]) { color-scheme: dark; }
    :host([hidden]) { display: none !important; }
    :host([data-placement="float"]) {
      position: fixed;
      top: 72px;
      right: 12px;
      width: min(402px, calc(100vw - 24px));
      z-index: 2147483646;
      pointer-events: none;
    }
    :host([data-placement="sidebar"]) {
      position: relative;
      width: 100%;
      margin: 0 0 12px;
      flex: 0 0 auto;
      pointer-events: auto;
      box-sizing: border-box;
    }
    :host([data-placement="sidebar"][data-expanded]) {
      height: var(--ytct-pane-height, calc(100vh - 80px));
      display: flex;
      flex-direction: column;
    }
    .card {
      pointer-events: auto;
      color: var(--ytct-fg);
      border: 1px solid var(--ytct-border);
      border-radius: 12px;
      background: var(--ytct-bg);
      overflow: hidden;
      box-sizing: border-box;
    }
    :host([data-placement="sidebar"][data-expanded]) .card {
      flex: 1 1 auto;
      min-height: 0;
      height: 100%;
      display: flex;
      flex-direction: column;
    }
    :host([data-placement="sidebar"][data-expanded]) .header {
      flex: 0 0 auto;
    }
    :host([data-placement="float"]) .card {
      box-shadow: 0 8px 28px rgba(0,0,0,.45);
    }
    @media (max-width: 700px) {
      :host([data-placement="float"]) {
        top: auto;
        right: 0;
        left: 0;
        bottom: 0;
        width: 100%;
      }
      :host([data-placement="float"]) .card { border-radius: 12px 12px 0 0; }
      .list { max-height: 32vh !important; }
    }
    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px 10px;
    }
    .card:has(.body[hidden]) .header {
      padding-bottom: 14px;
    }
    .title-wrap {
      min-width: 0;
    }
    .title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 16px;
      font-weight: 500;
    }
    .title svg {
      width: 20px;
      height: 20px;
      flex: 0 0 auto;
      fill: currentColor;
    }
    .meta {
      margin-top: 4px;
      color: var(--ytct-muted);
      font-size: 13px;
    }
    .meta a {
      color: var(--ytct-link);
      text-decoration: none;
    }
    .meta a:hover {
      text-decoration: underline;
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 0 0 auto;
    }
    button {
      appearance: none;
      border: 0;
      background: var(--ytct-chip);
      color: var(--ytct-fg);
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      border-radius: 18px;
      padding: 6px 12px;
      cursor: pointer;
    }
    button:hover {
      background: var(--ytct-hover);
    }
    button.icon {
      width: 36px;
      height: 36px;
      padding: 0;
      display: grid;
      place-items: center;
      border-radius: 50%;
      background: transparent;
    }
    button.icon svg {
      width: 22px;
      height: 22px;
      fill: currentColor;
    }
    .body {
      padding: 0 10px 12px;
    }
    :host([data-placement="sidebar"][data-expanded]) .body {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }
    .body[hidden] {
      display: none !important;
    }
    .filter {
      width: 100%;
      box-sizing: border-box;
      margin: 0 0 8px;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--ytct-border);
      background: var(--ytct-chip);
      color: var(--ytct-fg);
      font: inherit;
      font-size: 13px;
      outline: none;
      color-scheme: inherit;
    }
    .filter::placeholder {
      color: var(--ytct-muted);
    }
    .filter:focus {
      border-color: var(--ytct-link);
    }
    .list {
      max-height: min(420px, 52vh);
      overflow: auto;
      padding-right: 2px;
    }
    :host([data-placement="sidebar"][data-expanded]) .filter {
      flex: 0 0 auto;
    }
    :host([data-placement="sidebar"][data-expanded]) .list {
      flex: 1 1 auto;
      min-height: 0;
      max-height: none !important;
    }
    .row {
      display: grid;
      grid-template-columns: auto 1fr auto;
      align-items: start;
      gap: 10px;
      width: 100%;
      text-align: left;
      background: transparent;
      border-radius: 8px;
      padding: 8px 10px;
      font-weight: 400;
    }
    .row:hover {
      background: var(--ytct-hover);
    }
    .row.current {
      background: var(--ytct-hover);
      box-shadow: inset 3px 0 0 var(--ytct-link);
    }
    .time {
      color: var(--ytct-link);
      font-variant-numeric: tabular-nums;
      font-weight: 500;
      white-space: nowrap;
    }
    .desc {
      color: var(--ytct-fg);
      overflow-wrap: anywhere;
    }
    .badge {
      color: var(--ytct-muted);
      font-size: 11px;
      font-weight: 500;
      letter-spacing: 0.02em;
      padding-top: 2px;
    }
    .empty, .status {
      padding: 4px 16px 16px;
      color: var(--ytct-muted);
      font-size: 13px;
    }
    .hidden { display: none !important; }
  `;

  function isYouTubeDark() {
    const html = document.documentElement;
    if (html.hasAttribute('dark')) return true;
    if (html.getAttribute('color-scheme') === 'dark') return true;
    const app = document.querySelector('ytd-app, ytd-masthead');
    if (app?.hasAttribute('dark')) return true;
    const scheme = `${getComputedStyle(html).colorScheme} ${getComputedStyle(app || html).colorScheme}`;
    if (/\bdark\b/i.test(scheme)) return true;
    const bg = getComputedStyle(app || html).backgroundColor;
    const rgb = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (rgb) {
      const lum = (0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3])) / 255;
      return lum < 0.45;
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function readYtThemeVars() {
    const resolved = {};
    const sources = [
      document.querySelector('ytd-app'),
      document.querySelector('ytd-watch-flexy'),
      document.querySelector('ytd-masthead'),
      document.documentElement,
      document.body,
    ].filter(Boolean);
    for (const source of sources) {
      const style = getComputedStyle(source);
      for (const key of YT_THEME_VARS) {
        if (resolved[key]) continue;
        const value = style.getPropertyValue(key).trim();
        if (value && value !== 'inherit' && value !== 'initial' && value !== 'unset') {
          resolved[key] = value;
        }
      }
    }
    return resolved;
  }

  function applyTheme(host) {
    const dark = isYouTubeDark();
    const palette = dark ? THEME.dark : THEME.light;
    const yt = readYtThemeVars();
    host.dataset.theme = dark ? 'dark' : 'light';
    host.style.colorScheme = dark ? 'dark' : 'light';
    for (const [key, value] of Object.entries(yt)) {
      host.style.setProperty(key, value);
    }
    host.style.setProperty(
      '--ytct-bg',
      yt['--yt-spec-raised-background'] || yt['--yt-spec-base-background'] || yt['--yt-sys-color-surface'] || palette.bg
    );
    host.style.setProperty(
      '--ytct-fg',
      yt['--yt-spec-text-primary'] || yt['--yt-sys-color-on-surface'] || palette.fg
    );
    host.style.setProperty(
      '--ytct-muted',
      yt['--yt-spec-text-secondary'] || yt['--yt-sys-color-on-surface-variant'] || palette.muted
    );
    host.style.setProperty('--ytct-border', yt['--yt-spec-10-percent-layer'] || palette.border);
    host.style.setProperty('--ytct-chip', yt['--yt-spec-badge-chip-background'] || yt['--yt-spec-additive-background'] || palette.chip);
    host.style.setProperty('--ytct-hover', yt['--yt-spec-10-percent-layer'] || palette.hover);
    host.style.setProperty('--ytct-link', yt['--yt-spec-call-to-action'] || palette.link);
  }

  function ensureHost() {
    if (hostEl) return hostEl;
    hostEl = document.getElementById(HOST_ID);
    if (hostEl?.shadowRoot) {
      bindPersistentControls(hostEl);
      return hostEl;
    }
    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.attachShadow({ mode: 'open' });
    applyTheme(hostEl);
    bindPersistentControls(hostEl);
    return hostEl;
  }

  function isUsableSidebar(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 280 && rect.bottom > 80;
  }

  function findSidebarTarget() {
    const candidates = [
      document.querySelector('#secondary-inner'),
      document.querySelector('ytd-watch-flexy #secondary'),
      document.querySelector('#secondary'),
      document.querySelector('#related'),
    ];
    return candidates.find(isUsableSidebar) || null;
  }

  function mountHost(host) {
    if (!isCurrentInstance()) return;
    if (timestampsDismissed()) {
      enforceTimestampsClosed();
      return;
    }
    applyTheme(host);
    if (!isWatchPage() || document.fullscreenElement || !panelVisible) {
      host.setAttribute('hidden', '');
      host.removeAttribute('data-expanded');
      host.style.removeProperty('--ytct-pane-height');
      return;
    }
    host.removeAttribute('hidden');

    const sidebar = findSidebarTarget();
    if (sidebar) {
      host.dataset.placement = 'sidebar';
      const related = [...sidebar.children].find((child) => {
        const id = child.id;
        return id === 'related' || id === 'panels' || child.tagName === 'YTD-WATCH-NEXT-SECONDARY-RESULTS-RENDERER';
      });
      if (related) {
        if (host.nextElementSibling !== related) related.before(host);
      } else if (host.parentElement !== sidebar || sidebar.firstElementChild !== host) {
        sidebar.prepend(host);
      }
      fitSidebarPanel(host);
      return;
    }

    host.dataset.placement = 'float';
    host.removeAttribute('data-expanded');
    host.style.removeProperty('--ytct-pane-height');
    const target = document.body || document.documentElement;
    if (target && host.parentElement !== target) target.appendChild(host);
  }

  function fitSidebarPanel(host, { force = false } = {}) {
    const expanded = host.dataset.placement === 'sidebar'
      && !timestampsCollapsed
      && !host.hasAttribute('hidden')
      && window.innerWidth > 700;
    if (expanded) host.setAttribute('data-expanded', '');
    else host.removeAttribute('data-expanded');
    if (!expanded) {
      host.style.removeProperty('--ytct-pane-height');
      return;
    }
    if (!force && host.style.getPropertyValue('--ytct-pane-height')) return;
    // Document offset stays stable while the page scrolls. Near the masthead,
    // fill down to the bottom of the window. Lower on the page (theater),
    // still use one screen so the column fills once it scrolls into view.
    const topInPage = host.getBoundingClientRect().top + window.scrollY;
    const origin = topInPage > 0 && topInPage < 240 ? topInPage : 56;
    const height = Math.max(320, Math.round(window.innerHeight - origin - 16));
    const next = `${height}px`;
    if (host.style.getPropertyValue('--ytct-pane-height') !== next) {
      host.style.setProperty('--ytct-pane-height', next);
    }
  }

  function hostPlacementOk(host) {
    if (!host.isConnected) return false;
    const parent = host.parentElement;
    if (!parent) return false;
    if (parent.id === 'secondary-inner' || parent.id === 'secondary' || parent.id === 'related') return true;
    if (findSidebarTarget()) return false;
    return parent === (document.body || document.documentElement);
  }

  function scheduleMount() {
    if (mountFrame) return;
    mountFrame = requestAnimationFrame(() => {
      mountFrame = 0;
      if (!hostEl || !panelVisible) return;
      if (!hostPlacementOk(hostEl)) mountHost(hostEl);
    });
  }

  function hidePanel() {
    panelVisible = false;
    panelState = null;
    lastActiveIndex = -1;
    if (progressRenderTimer) {
      clearTimeout(progressRenderTimer);
      progressRenderTimer = 0;
    }
    if (timeRaf) {
      cancelAnimationFrame(timeRaf);
      timeRaf = 0;
    }
    if (!hostEl) return;
    hostEl.setAttribute('hidden', '');
    hostEl.removeAttribute('data-expanded');
    hostEl.style.removeProperty('--ytct-pane-height');
  }

  function removeHost() {
    usingNativeChapters = false;
    commentStore = new Map();
    hidePanel();
    hostEl?.remove();
    hostEl = null;
    document.getElementById(HOST_ID)?.remove();
  }

  function clockIcon() {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 1 0 .001 20.001A10 10 0 0 0 12 2Zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16Zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7Z"/></svg>`;
  }

  function refreshIcon() {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.65 6.35A7.96 7.96 0 0 0 12 4V1L7 6l5 5V7c2.76 0 5 2.24 5 5a5 5 0 0 1-8.9 3.1L6.24 16.5A8 8 0 0 0 20 12c0-2.21-.9-4.21-2.35-5.65zM6.35 17.65A7.96 7.96 0 0 0 12 20v3l5-5-5-5v3a5 5 0 0 1-5-5c0-1.02.3-1.96.82-2.75L6.24 7.5A7.96 7.96 0 0 0 4 12c0 2.21.9 4.21 2.35 5.65z"/></svg>`;
  }

  function closeIcon() {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`;
  }

  function renderShell(host, { title, meta, bodyHtml, collapsed = false, showCopy = false }) {
    const shadow = host.shadowRoot;
    shadow.innerHTML = `
      <style>${CSS}</style>
      <section class="card">
        <div class="header">
          <div class="title-wrap">
            <div class="title">${clockIcon()}<span>${title}</span></div>
            <div class="meta">${meta || ''}</div>
          </div>
          <div class="actions">
            <button class="icon refresh ${showCopy ? '' : 'hidden'}" type="button" aria-label="Refresh timestamps from loaded comments" title="Refresh from loaded comments">
              ${refreshIcon()}
            </button>
            <button class="copy ${showCopy ? '' : 'hidden'}" type="button">Copy</button>
            <button class="icon toggle" type="button" aria-label="${collapsed ? 'Expand timestamp list' : 'Minimize timestamp list'}" title="${collapsed ? 'Expand' : 'Minimize'}">
              <svg viewBox="0 0 24 24"><path d="${collapsed ? 'M7 10l5 5 5-5' : 'M7 14l5-5 5 5'}"/></svg>
            </button>
            <button class="icon close" type="button" aria-label="Close timestamps" title="Close">
              ${closeIcon()}
            </button>
          </div>
        </div>
        <div class="body" ${collapsed ? 'hidden' : ''}>${bodyHtml}</div>
      </section>
    `;
  }



  function controlFromEvent(event, className) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const nodes = path.length ? path : [event.target];
    for (const node of nodes) {
      if (node?.nodeType === 1 && node.classList?.contains(className)) return node;
    }
    return null;
  }

  function bindPersistentControls(host) {
    const shadow = host.shadowRoot;
    if (!shadow || shadow.__ytctBound === '2') return;
    shadow.__ytctBound = '2';
    shadow.addEventListener('pointerdown', (event) => {
      if (!controlFromEvent(event, 'close')) return;
      event.preventDefault();
      event.stopPropagation();
      dismissTimestamps();
    }, true);
    shadow.addEventListener('click', (event) => {
      if (controlFromEvent(event, 'close')) {
        event.preventDefault();
        event.stopPropagation();
        dismissTimestamps();
        return;
      }
      const toggle = controlFromEvent(event, 'toggle');
      if (!toggle) return;
      const body = shadow.querySelector('.body');
      if (!body) return;
      const hidden = body.hasAttribute('hidden');
      timestampsCollapsed = !hidden;
      if (hidden) body.removeAttribute('hidden');
      else body.setAttribute('hidden', '');
      const path = toggle.querySelector('path');
      if (path) path.setAttribute('d', hidden ? 'M7 14l5-5 5 5' : 'M7 10l5 5 5-5');
      toggle.setAttribute('aria-label', hidden ? 'Minimize timestamp list' : 'Expand timestamp list');
      toggle.title = hidden ? 'Minimize' : 'Expand';
      fitSidebarPanel(host, { force: true });
    });
  }

  function escapeAttr(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;');
  }

  function renderList(host, merged, videoId) {
    if (!isCurrentInstance() || timestampsDismissed()) {
      enforceTimestampsClosed();
      return;
    }
    panelVisible = true;
    const previousFilter = host.shadowRoot?.querySelector('.filter')?.value || '';
    const previousScroll = host.shadowRoot?.querySelector('.list')?.scrollTop || 0;
    const useHours = merged.entries.some((item) => item.seconds >= 3600);
    const sourceHref = merged.primary?.id
      ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&lc=${encodeURIComponent(merged.primary.id)}`
      : '';
    const extra =
      merged.added > 0
        ? ` · +${merged.added} from ${merged.extraSources} other comment${merged.extraSources === 1 ? '' : 's'}`
        : '';
    const meta = merged.primary
      ? `${merged.entries.length} timestamps · from ${
          sourceHref
            ? `<a href="${escapeAttr(sourceHref)}" target="_blank" rel="noopener">${escapeAttr(merged.primary.author)}</a>`
            : escapeAttr(merged.primary.author)
        } (${merged.primary.timestamps.length})${extra}`
      : `${merged.entries.length} timestamps`;

    const rows = merged.entries
      .map((item, index) => {
        const time = formatTime(item.seconds, useHours);
        const badge = item.merged ? `<span class="badge" title="Added from ${escapeAttr(item.sourceAuthor)}">+</span>` : '';
        return `<button type="button" class="row" data-index="${index}" data-seconds="${item.seconds}" title="${escapeAttr(item.sourceAuthor)}">
          <span class="time">${time}</span>
          <span class="desc"></span>
          ${badge}
        </button>`;
      })
      .join('');

    renderShell(host, {
      title: 'Comment timestamps',
      meta,
      bodyHtml: `
        <input class="filter" type="search" placeholder="Filter timestamps" spellcheck="false">
        <div class="list">${rows}</div>
      `,
      collapsed: timestampsCollapsed,
      showCopy: true,
    });

    const descNodes = host.shadowRoot.querySelectorAll('.row .desc');
    merged.entries.forEach((item, index) => {
      descNodes[index].textContent = item.description || '(no description)';
    });

    const list = host.shadowRoot.querySelector('.list');
    list.addEventListener('click', (event) => {
      const row = event.target.closest('.row');
      if (!row) return;
      seekTo(Number(row.dataset.seconds));
    });

    const filter = host.shadowRoot.querySelector('.filter');
    const applyFilter = () => {
      const q = filter.value.trim().toLowerCase();
      host.shadowRoot.querySelectorAll('.row').forEach((row, index) => {
        const item = merged.entries[index];
        const hay = `${formatTime(item.seconds, useHours)} ${item.description} ${item.sourceAuthor}`.toLowerCase();
        row.classList.toggle('hidden', Boolean(q) && !hay.includes(q));
      });
    };
    filter.addEventListener('input', applyFilter);
    if (previousFilter) {
      filter.value = previousFilter;
      applyFilter();
    }
    if (previousScroll) list.scrollTop = previousScroll;

    host.shadowRoot.querySelector('.refresh')?.addEventListener('click', (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      refreshFromVisibleComments(videoId);
      button.disabled = false;
    });

    host.shadowRoot.querySelector('.copy').addEventListener('click', async (event) => {
      const text = merged.entries
        .map((item) => {
          const time = formatTime(item.seconds, useHours);
          return item.description ? `${time} - ${item.description}` : time;
        })
        .join('\n');
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      const button = event.currentTarget;
      const original = button.textContent;
      button.textContent = 'Copied';
      setTimeout(() => {
        button.textContent = original;
      }, 1400);
    });

    bindPersistentControls(host);
    panelState = { merged, useHours, host, signature: panelState?.signature || '' };
    startTimeTracking();
  }

  function seekTo(seconds) {
    const video = document.querySelector('video.html5-main-video, ytd-player video, video');
    if (video) {
      video.currentTime = seconds;
      const play = video.play?.();
      if (play && typeof play.catch === 'function') play.catch(() => {});
    }
    try {
      const player = document.querySelector('#movie_player');
      if (player && typeof player.seekTo === 'function') player.seekTo(seconds, true);
    } catch {
      /* isolated world may not see player methods */
    }
  }

  function startTimeTracking() {
    if (timeRaf) cancelAnimationFrame(timeRaf);
    lastActiveIndex = -1;
    const tick = () => {
      timeRaf = requestAnimationFrame(tick);
      if (!panelState?.merged) return;
      const video = document.querySelector('video.html5-main-video, video');
      if (!video) return;
      const t = video.currentTime || 0;
      const entries = panelState.merged.entries;
      let index = -1;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].seconds <= t + 0.25) index = i;
        else break;
      }
      if (index === lastActiveIndex) return;
      lastActiveIndex = index;
      const rows = panelState.host.shadowRoot.querySelectorAll('.row');
      rows.forEach((row, i) => {
        const on = i === index;
        row.classList.toggle('current', on);
        if (on) {
          const list = row.parentElement;
          const rowTop = row.offsetTop;
          const rowBottom = rowTop + row.offsetHeight;
          const viewTop = list.scrollTop;
          const viewBottom = viewTop + list.clientHeight;
          if (rowTop < viewTop) list.scrollTop = rowTop;
          else if (rowBottom > viewBottom) list.scrollTop = rowBottom - list.clientHeight;
        }
      });
    };
    timeRaf = requestAnimationFrame(tick);
  }

  async function runForVideo(videoId) {
    const stayClosed = timestampsDismissedFor === videoId
      || document.documentElement.getAttribute('data-ytct-dismissed') === videoId;
    const keepChaptersClosed = chaptersDismissedFor === videoId;
    const keepDescriptionClosed = descriptionDismissedFor === videoId;
    const keepTranscriptClosed = transcriptDismissedFor === videoId;
    const keepProductsClosed = productsDismissedFor === videoId;
    abortController?.abort();
    abortController = new AbortController();
    const { signal } = abortController;
    lastActiveIndex = -1;
    panelState = null;
    parsedYtcfg = null;
    commentStore = new Map();
    usingNativeChapters = false;
    nativeLatchVideoId = null;
    chaptersExpectedVideoId = null;
    chaptersDismissedFor = keepChaptersClosed ? videoId : null;
    descriptionDismissedFor = keepDescriptionClosed ? videoId : null;
    transcriptDismissedFor = keepTranscriptClosed ? videoId : null;
    productsDismissedFor = keepProductsClosed ? videoId : null;
    timestampsDismissedFor = stayClosed ? videoId : null;
    if (!stayClosed && document.documentElement.getAttribute('data-ytct-dismissed') !== videoId) {
      document.documentElement.removeAttribute('data-ytct-dismissed');
    }
    timestampsCollapsed = true;
    if (!keepChaptersClosed) releaseManagedPanels();
    releaseDescriptionPanel();
    releaseTranscriptPanel();
    releaseProductPanels();
    navigationStartedAt = performance.now();
    pageDataSeqAtNav = pageDataSeq;
    if (dataUpdatedForVideoId !== videoId) dataUpdatedForVideoId = null;
    nativePursuitToken += 1;
    nativePursuitActive = false;
    if (watchNextCache?.videoId !== videoId) watchNextCache = null;
    hidePanel();
    if (stayClosed) {
      enforceTimestampsClosed();
      return;
    }
    console.info('[yt-comment-timestamps] scanning', videoId);

    try {
      if (await shouldUseNativeChapters(videoId, signal)) {
        if (signal.aborted || getVideoId() !== videoId) return;
        chaptersExpectedVideoId = videoId;
        const pursuitToken = nativePursuitToken + 1;
        nativePursuitToken = pursuitToken;
        nativePursuitActive = true;
        let opened = false;
        try {
          opened = await pursueNativeChapters(videoId, signal);
        } finally {
          if (nativePursuitToken === pursuitToken) nativePursuitActive = false;
        }
        if (signal.aborted || getVideoId() !== videoId) return;
        if (opened && noteNativeOpen(videoId)) return;
        console.info('[yt-comment-timestamps] native chapters not shown; scanning comments');
      }

      if (signal.aborted || getVideoId() !== videoId) return;
      const comments = await fetchComments(
        videoId,
        (partial) => {
          ingestComments(partial);
          scheduleProgressRender(videoId);
        },
        signal
      );
      ingestComments(comments);
      ingestComments(scrapeDomComments());
      if (progressRenderTimer) {
        clearTimeout(progressRenderTimer);
        progressRenderTimer = 0;
      }
      const found = refreshPanelFromStore(videoId);
      if (!found) {
        console.info('[yt-comment-timestamps] no timestamp comments');
      }
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError' || timestampsDismissed()) {
        enforceTimestampsClosed();
        return;
      }
      console.warn('[yt-comment-timestamps]', error);
      ingestComments(scrapeDomComments());
      const found = refreshPanelFromStore(videoId);
      if (!found) hidePanel();
    }
  }

  function onPageDataUpdated() {
    pageDataSeq += 1;
    const attr = document.querySelector('ytd-watch-flexy')?.getAttribute('video-id');
    if (attr && attr === getVideoId()) dataUpdatedForVideoId = attr;
    onNavigate();
  }

  function onNavigate() {
    if (!isCurrentInstance()) return;
    if (!isWatchPage()) {
      const flexyId = document.querySelector('ytd-watch-flexy')?.getAttribute('video-id');
      if (flexyId && currentVideoId && flexyId === currentVideoId) return;
      currentVideoId = null;
      chaptersExpectedVideoId = null;
      nativeLatchVideoId = null;
      abortController?.abort();
      removeHost();
      return;
    }
    const videoId = getVideoId();
    if (!videoId || videoId === currentVideoId) {
      if (hostEl && panelVisible) scheduleMount();
      return;
    }
    currentVideoId = videoId;
    runForVideo(videoId);
  }

  const remountObserver = new MutationObserver(() => {
    if (!isCurrentInstance()) return;
    if (timestampsDismissed()) {
      enforceTimestampsClosed();
      return;
    }
    if (hostEl && panelVisible) scheduleMount();
  });
  remountObserver.observe(document.documentElement, { childList: true, subtree: true });

  document.addEventListener('fullscreenchange', () => {
    if (hostEl) mountHost(hostEl);
  });
  window.addEventListener('resize', () => {
    if (hostEl) fitSidebarPanel(hostEl, { force: true });
  });
  new MutationObserver(() => {
    if (hostEl) applyTheme(hostEl);
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['dark', 'style', 'color-scheme'],
  });

  document.addEventListener('click', onEngagementPanelClick, true);
  document.addEventListener('yt-navigate-finish', onNavigate);
  document.addEventListener('yt-page-data-updated', onPageDataUpdated);
  window.addEventListener('yt-navigate-finish', onNavigate);
  window.addEventListener('yt-page-data-updated', onPageDataUpdated);
  window.addEventListener('popstate', onNavigate);
  setInterval(() => {
    if (!isCurrentInstance()) return;
    try {
      onNavigate();
      enforceTimestampsClosed();
      syncDismissedChapters();
      syncDescriptionPanel();
      syncTranscriptPanel();
      syncProductPanels();
    } catch (error) {
      console.warn('[yt-comment-timestamps]', error);
    }
  }, 1500);

  console.info('[yt-comment-timestamps] loaded on', location.href);
  try {
    onNavigate();
  } catch (error) {
    console.error('[yt-comment-timestamps] startup failed', error);
  }
})();
