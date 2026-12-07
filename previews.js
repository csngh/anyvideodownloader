import { mediaResourceKey } from "./media.js";

// This function runs in the selected tab's isolated world.
function readPageMedia() {
  const meta = (selector) => document.querySelector(selector)?.getAttribute("content")?.trim() || "";
  const ogTitle = meta('meta[property="og:title"]');
  const pageTitle = document.title.trim();
  const pageImage = webImage(meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]'));
  const videoPage = meta('meta[property="og:type"]').startsWith("video") ||
    Boolean(meta('meta[property="og:video"], meta[property="og:video:url"]'));

  function webImage(value) {
    if (!value) return "";
    try {
      const url = new URL(value, document.baseURI);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* The page did not provide a usable image URL. */ }
    return "";
  }

  function frame(video) {
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return "";
    const canvas = document.createElement("canvas");
    const scale = Math.min(160 / video.videoWidth, 90 / video.videoHeight, 1);
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    try {
      const context = canvas.getContext("2d");
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.72);
    } catch { return ""; }
  }

  const roots = [document];
  const media = [];
  let visited = 0;
  for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node && visited < 5000 && media.length < 12; node = walker.nextNode()) {
      visited++;
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (node.matches("video, audio")) media.push(node);
    }
    if (visited >= 5000 || media.length >= 12) break;
  }

  const players = media.map((player) => {
    const source = player.currentSrc || player.src;
    const video = player.tagName === "VIDEO";
    const duration = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : undefined;
    const intentionalAudio = (player.controls && player.getClientRects().length > 0) ||
      (duration >= 5 && player.played.length > 0);
    let host = player.getRootNode().host;
    while (host && !host.matches("mux-player, mux-video")) host = host.getRootNode().host;
    return {
      currentUrl: player.currentSrc.split("#", 1)[0],
      loadedSource: (video || intentionalAudio) && player.readyState >= 1 &&
        /^https?:\/\//i.test(player.currentSrc) ? player.currentSrc : "",
      urls: [player.currentSrc, player.src, ...[...player.querySelectorAll("source[src]")].map((node) => node.src)]
        .filter(Boolean).map((url) => url.split("#", 1)[0]),
      playing: !player.paused && !player.ended,
      duration,
      opaque: video && (source.startsWith("blob:") || Boolean(player.srcObject)),
      playbackId: host?.getAttribute("playback-id"),
      title: (host?.getAttribute("metadata-video-title") || player.getAttribute("title") ||
        player.getAttribute("aria-label") || "").trim().slice(0, 200),
      frame: video ? frame(player) : "",
      poster: video ? webImage(player.poster || host?.getAttribute("poster")) : ""
    };
  });
  return { ogTitle: ogTitle.slice(0, 200), pageTitle: pageTitle.slice(0, 200), pageImage, videoPage, players };
}

export async function readPreviews(tabId, items) {
  const knownFrames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []);
  const frameIds = [...new Set([0, ...items.map(({ frameId }) => frameId ?? 0),
    ...(knownFrames || []).map(({ frameId }) => frameId)])].filter((id) => id >= 0).slice(0, 9);
  const sources = [];
  const frames = new Map(await Promise.all(frameIds.map(async (frameId) => {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: readPageMedia
    }).catch(() => []);
    const [frame] = results;
    for (const { loadedSource } of frame?.result?.players || []) {
      if (loadedSource) sources.push({ frameId, documentId: frame.documentId, url: loadedSource });
    }
    return [frameId, frame?.result];
  })));
  const previews = new Map();
  for (const item of items) {
    const top = frames.get(0);
    const frameId = frames.get(item.frameId ?? 0) ? item.frameId ?? 0 : 0;
    const page = frames.get(frameId);
    if (!page) continue;
    const isStream = item.kind === "HLS" || item.kind === "DASH";
    const url = item.url.split("#", 1)[0];
    const address = new URL(url);
    const playbackId = address.hostname === "stream.mux.com"
      ? address.pathname.match(/^\/([\w-]+)\.m3u8$/)?.[1] : undefined;
    const identity = mediaResourceKey(item);
    function matches(source) {
      if (source === url) return true;
      if (isStream || !/^https?:\/\//i.test(source)) return false;
      try {
        return mediaResourceKey({ kind: item.kind, url: source }) === identity;
      } catch {
        return false;
      }
    }
    let player = page.players.find((candidate) => matches(candidate.currentUrl)) ||
      page.players.find((candidate) =>
        candidate.urls.some(matches) || (playbackId && candidate.playbackId === playbackId));
    const exact = Boolean(player);
    if (!player && isStream) {
      const opaque = page.players.filter((candidate) => candidate.opaque);
      const playing = opaque.filter((candidate) => candidate.playing);
      player = opaque.length === 1 ? opaque[0] : playing.length === 1 ? playing[0] : undefined;
    }
    if (!player && !isStream) continue;
    previews.set(item.id, {
      exact,
      playerKey: exact && !isStream ? `${frameId}:${page.players.indexOf(player)}` : undefined,
      current: Boolean(player && matches(player.currentUrl)),
      duration: player?.duration,
      title: player?.title || page.ogTitle || top?.ogTitle || (page === top ? page.pageTitle : top?.pageTitle || page.pageTitle),
      image: player?.frame,
      poster: player?.poster || ((player || page.videoPage) && page.players.length <= 1 ? page.pageImage : "")
    });
  }
  return { previews, sources };
}
