import { detectMedia, downloadFilename, isBlocked, mediaResourceKey } from "./media.js";
import { isPrivate, session } from "./session.js";
import { describePlaylist } from "./hls.js";

const webUrls = ["http://*/*", "https://*/*"];
const maxItems = 40;
const maxMediaOrigins = 100;
const candidateLifetime = 30_000;
const maxCandidates = 512;
const playlistCandidates = new Map();
const candidateKey = (tabId, frameId, url) => JSON.stringify([tabId, frameId, url]);
const tabKey = (tabId) => `tab:${tabId}`;
const pendingMediaKey = (tabId) => `navigation:${tabId}`;
const blobKey = (id) => `download:${id}`;
const hlsJobKey = "hlsJob";
const blockedMessage = "Downloads are not available on this site.";
const jobRuleId = 1;
let nextLookupRuleId = 1000;
const offscreenUrl = chrome.runtime.getURL("offscreen.html");
let pendingWrites = Promise.resolve();
let creatingOffscreen;
let startingHls = false;
const seenOrigins = new Map();

function updateTabs(change) {
  const operation = pendingWrites.then(change);
  pendingWrites = operation.catch(console.error);
  return operation;
}

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, timeStamp, url }) => {
  if (frameId !== 0) return;
  seenOrigins.delete(tabId);
  for (const [key, request] of playlistCandidates) {
    if (request.tabId === tabId && request.timeStamp < timeStamp) playlistCandidates.delete(key);
  }
  updateTabs(async () => {
    const key = pendingMediaKey(tabId);
    const { [key]: pending } = await session.get(key);
    const items = pending?.item.url === url &&
      Math.abs(pending.timeStamp - timeStamp) < 5000 ? [pending.item] : [];
    await session.remove(key);
    await session.set({ [tabKey(tabId)]: { items, documentId, timeStamp, url } });
    await setBadge(tabId, items.length);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  seenOrigins.delete(tabId);
  for (const [key, request] of playlistCandidates) {
    if (request.tabId === tabId) playlistCandidates.delete(key);
  }
  updateTabs(() => session.remove([tabKey(tabId), pendingMediaKey(tabId)]));
});

chrome.webRequest.onResponseStarted.addListener((request) => {
  if (request.tabId < 0) return;
  const media = detectMedia(request);
  const url = new URL(request.url);
  const segment = request.statusCode >= 200 && request.statusCode < 300 &&
    (/\.(?:m4s|cmfv|cmfa|ts|m2ts|aac)$/i.test(url.pathname) ||
      request.responseHeaders?.some(({ name, value }) =>
        name.toLowerCase() === "content-type" && /^video\/mp2t\b/i.test(value)));
  if ((!media && !segment || media?.kind === "HLS") && request.method === "GET" && request.type === "xmlhttprequest" &&
    request.statusCode >= 200 && request.statusCode < 300) {
    const mime = request.responseHeaders?.find(({ name }) => name.toLowerCase() === "content-type")
      ?.value?.split(";", 1)[0].trim().toLowerCase();
    if (media?.kind === "HLS" || !mime || ["text/plain", "application/octet-stream", "binary/octet-stream", "application/binary"].includes(mime)) {
      const { tabId, frameId, documentId, url, type, timeStamp, statusCode } = request;
      if (playlistCandidates.size >= maxCandidates) playlistCandidates.delete(playlistCandidates.keys().next().value);
      playlistCandidates.set(candidateKey(tabId, frameId, url), { tabId, frameId, documentId, url, type, timeStamp, statusCode, media });
    }
  }
  const listed = media?.kind === "Audio" && request.type !== "main_frame" ? undefined : media;
  if (!media && !segment) {
    // Playlists may point at hosts that only serve renditions or segments the
    // player fetched without us recognizing them; remember the hosts it used.
    if (!["xmlhttprequest", "media", "other"].includes(request.type)) return;
    const seen = seenOrigins.get(request.tabId) ?? new Set();
    seenOrigins.set(request.tabId, seen);
    if (seen.has(url.origin)) return;
    seen.add(url.origin);
  }
  recordMedia(request, url, listed);
}, { urls: webUrls }, ["responseHeaders"]);

function recordMedia(request, url, media) {
  return updateTabs(async () => {
    const key = tabKey(request.tabId);
    const tab = await chrome.tabs.get(request.tabId).catch(() => null);
    if (!tab || tab.incognito !== isPrivate || isBlocked(tab.url) || isBlocked(url.href)) return;
    const { [key]: state = { items: [] } } = await session.get(key);
    if (request.type === "main_frame") {
      if (!media) return;
      if (state.url !== media.url || request.timeStamp < state.timeStamp) {
        await session.set({
          [pendingMediaKey(request.tabId)]: {
            item: { ...media, id: crypto.randomUUID() }, timeStamp: request.timeStamp
          }
        });
        return;
      }
    } else if (request.timeStamp < state.timeStamp ||
      (request.frameId === 0 && state.documentId && request.documentId &&
        state.documentId !== request.documentId)) return;

    state.origins ??= [];
    const newOrigin = !state.origins.includes(url.origin) && state.origins.length < maxMediaOrigins;
    if (newOrigin) state.origins.push(url.origin);
    if (!media) {
      if (newOrigin) await session.set({ [key]: state });
      return;
    }
    const identity = mediaResourceKey(media);
    if (state.dismissed?.includes(identity) || state.dismissed?.includes(media.url)) return;

    const index = state.items.findIndex((item) => item.url === media.url || mediaResourceKey(item) === identity);
    if (index >= 0) {
      const current = state.items[index];
      const updatedUrl = media.url !== current.url && !request.fromPlayer &&
        request.timeStamp >= (current.observedAt || 0);
      const bytes = updatedUrl ? media.bytes || current.bytes : current.bytes || media.bytes;
      const newPlaylist = media.playlist && JSON.stringify(media.playlist) !== JSON.stringify(current.playlist);
      if (!newOrigin && !newPlaylist && !updatedUrl && bytes === current.bytes) return;
      if (newPlaylist) Object.assign(current, media);
      if (updatedUrl) Object.assign(current, { ...media, observedAt: request.timeStamp });
      current.bytes = bytes;
    } else {
      state.items.unshift({ ...media, id: crypto.randomUUID(), observedAt: request.timeStamp });
      state.items.length = Math.min(state.items.length, maxItems);
    }

    await session.set({ [key]: state });
    await setBadge(request.tabId, state.items.length);
  });
}

async function acceptHlsSignal(message, sender) {
  if (!Number.isInteger(sender.tab?.id) || !Number.isInteger(sender.frameId) ||
    sender.tab.incognito !== isPrivate || typeof message.url !== "string" || typeof message.text !== "string") return;
  const lines = message.text.slice(0, 64 * 1024).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") return;
  const key = candidateKey(sender.tab.id, sender.frameId, message.url);
  if (!playlistCandidates.has(key)) {
    // The page and webRequest events are delivered independently.
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  const request = playlistCandidates.get(key);
  if (!request || Date.now() - request.timeStamp > candidateLifetime ||
    (request.documentId && sender.documentId !== request.documentId)) return;
  playlistCandidates.delete(key);
  const url = new URL(request.url);
  const media = request.media || detectMedia(request, true);
  if (media) await recordMedia(request, url, { ...media, playlist: describePlaylist(lines, url) });
}

async function discoverPlaying(tabId, sources) {
  if (!Array.isArray(sources)) return;
  for (const { url: source, frameId, documentId } of sources.slice(0, 12)) {
    let url;
    try { url = new URL(source); } catch { continue; }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !Number.isInteger(frameId) || typeof documentId !== "string") continue;
    url.hash = "";
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
    if (frame?.documentId !== documentId) continue;
    const request = { tabId, frameId, documentId, url: url.href, statusCode: 200, timeStamp: Date.now(), type: "media", fromPlayer: true };
    const media = detectMedia(request);
    if (media) await recordMedia(request, url, media);
  }
}

function setBadge(tabId, count) {
  return chrome.action.setBadgeText({ tabId, text: count ? String(count) : "" }).catch(() => {});
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [offscreenUrl], incognito: isPrivate
  });
  if (contexts.length) return;
  creatingOffscreen ??= chrome.offscreen.createDocument({
    url: offscreenUrl, reasons: ["BLOBS"], justification: "Assemble a selected HLS video into a downloadable file."
  }).finally(() => { creatingOffscreen = undefined; });
  await creatingOffscreen;
}

async function releaseBlob(id) {
  const key = blobKey(id);
  const { [key]: url } = await session.get(key);
  if (!url) return;
  await session.remove(key);
  await revokeBlob(url);
}

function revokeBlob(url) {
  return chrome.runtime.sendMessage({ target: "offscreen", type: "revoke", url }).catch(() => {});
}

chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state?.current === "complete" || state?.current === "interrupted") {
    void releaseBlob(id).catch(console.error);
  }
});

chrome.downloads.onErased.addListener((id) => {
  void releaseBlob(id).catch(console.error);
});

async function selectedMedia(tabId, mediaId) {
  await pendingWrites;
  const key = tabKey(tabId);
  const { [key]: state } = await session.get(key);
  const item = state?.items.find(({ id }) => id === mediaId);
  if (!item) throw new Error("This media is no longer listed. Play it again to rediscover it.");
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (isBlocked(tab?.url) || isBlocked(item.url)) throw new Error(blockedMessage);
  return { item, origins: state.origins || [] };
}

// The extension's own HLS requests carry no Origin or Referer, which some servers
// reject. Present the tab's site, as the player's own requests do. A download keeps
// its rule for the whole job; quality lookups get short-lived rules of their own so
// they can never replace or remove the rule of a running download.
async function usePageContext(ruleId, tabId, origins) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const site = /^https?:/.test(tab?.url || "") ? new URL(tab.url).origin : null;
  const domains = [...new Set(origins.map((origin) => new URL(origin).hostname))];
  const addRules = site && domains.length ? [{
    id: ruleId, priority: ruleId === jobRuleId ? 2 : 1,
    action: { type: "modifyHeaders", requestHeaders: [
      { header: "Origin", operation: "set", value: site },
      { header: "Referer", operation: "set", value: `${site}/` }
    ] },
    condition: { requestDomains: domains, resourceTypes: ["xmlhttprequest"], tabIds: [chrome.tabs.TAB_ID_NONE] }
  }] : [];
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId], addRules });
}

function clearPageContext(ruleId) {
  return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
}

async function qualities(tabId, mediaId) {
  const { item, origins } = await selectedMedia(tabId, mediaId);
  if (item.kind !== "HLS") throw new Error("This item has no HLS qualities.");
  await ensureOffscreen();
  const ruleId = nextLookupRuleId++;
  try {
    await usePageContext(ruleId, tabId, origins);
    return await chrome.runtime.sendMessage({ target: "offscreen", type: "qualities", url: item.url, origins });
  } finally {
    await clearPageContext(ruleId);
  }
}

async function download({ tabId, mediaId, format, variantId, title, name }) {
  const { item, origins } = await selectedMedia(tabId, mediaId);
  if (item.kind === "DASH") throw new Error("DASH downloads are unsupported.");
  if (item.kind !== "HLS") {
    const id = await chrome.downloads.download({
      url: item.url, filename: downloadFilename(item, { name }), conflictAction: "uniquify"
    });
    return { id };
  }
  if (!["mp4", "ts"].includes(format) || typeof variantId !== "string") {
    throw new Error("Choose an HLS quality and file format first.");
  }
  if (startingHls) throw new Error("An HLS download is already starting.");
  startingHls = true;
  try {
    await ensureOffscreen();
    const status = await chrome.runtime.sendMessage({ target: "offscreen", type: "status" });
    if (status?.busy) throw new Error("Wait for the current HLS download to finish, then try again.");
    const job = {
      id: crypto.randomUUID(), tabId, mediaId, filename: downloadFilename(item, { title, name, format }),
      state: "assembling"
    };
    await session.set({ [hlsJobKey]: job });
    try {
      await usePageContext(jobRuleId, tabId, origins);
      const reply = await chrome.runtime.sendMessage({
        target: "offscreen", type: "assemble", jobId: job.id, url: item.url, format, variantId, origins
      });
      if (!reply?.accepted) throw new Error(reply?.error || "Could not start assembling the stream.");
    } catch (error) {
      await clearPageContext(jobRuleId);
      await session.set({ [hlsJobKey]: { ...job, state: "error", error: error.message } });
      throw error;
    }
    return { queued: true };
  } finally {
    startingHls = false;
  }
}

function dismiss(tabId, mediaId, aliases) {
  return updateTabs(async () => {
    const key = tabKey(tabId);
    const { [key]: state } = await session.get(key);
    const ids = new Set([mediaId, ...(Array.isArray(aliases) ? aliases.slice(0, maxItems) : [])]);
    const removed = state?.items.filter(({ id }) => ids.has(id));
    if (!removed?.length) return;
    state.dismissed = [...(state.dismissed || []), ...removed.map(mediaResourceKey)].slice(-maxItems);
    state.items = state.items.filter(({ id }) => !ids.has(id));
    await session.set({ [key]: state });
    await setBadge(tabId, state.items.length);
  });
}

async function finishHls({ jobId, url, error }) {
  const { hlsJob } = await session.get(hlsJobKey);
  if (hlsJob?.id !== jobId || hlsJob.state !== "assembling") {
    if (url) await revokeBlob(url);
    return;
  }
  await clearPageContext(jobRuleId);
  try {
    if (!url) throw new Error(error || "Could not assemble the stream.");
    let id;
    try {
      id = await chrome.downloads.download({ url, filename: hlsJob.filename, conflictAction: "uniquify" });
    } catch (downloadError) {
      await revokeBlob(url);
      throw downloadError;
    }
    await session.set({ [blobKey(id)]: url });
    const [entry] = await chrome.downloads.search({ id });
    if (!entry || entry.state !== "in_progress") await releaseBlob(id);
    if (entry?.state === "interrupted") throw new Error("The browser interrupted the download.");
    await session.set({ [hlsJobKey]: { ...hlsJob, state: "started" } });
  } catch (failure) {
    await session.set({ [hlsJobKey]: { ...hlsJob, state: "error", error: failure.message } });
  }
}

async function updateHlsProgress({ jobId, done, total }) {
  const { hlsJob } = await session.get(hlsJobKey);
  if (hlsJob?.id === jobId && hlsJob.state === "assembling") {
    await session.set({ [hlsJobKey]: { ...hlsJob, done, total } });
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "detected-hls" && sender.id === chrome.runtime.id && sender.tab) {
    acceptHlsSignal(message, sender).then(() => respond({}), (error) => respond({ error: error.message }));
    return true;
  }
  if (sender.url === offscreenUrl && ["hls-result", "hls-progress"].includes(message?.type)) {
    const action = message.type === "hls-result" ? finishHls : updateHlsProgress;
    action(message).then(() => respond({}), (error) => respond({ error: error.message }));
    return true;
  }
  if (sender.url === chrome.runtime.getURL("popup.html") && message?.type === "hls-status") {
    if (startingHls) {
      respond({ active: true });
      return;
    }
    chrome.runtime.sendMessage({ target: "offscreen", type: "status" }).then(
      (status) => respond({ active: status?.activeJobId === message.jobId }),
      () => respond({ active: false })
    );
    return true;
  }
  if (sender.url === chrome.runtime.getURL("popup.html") && message?.type === "discover-playing" &&
    Number.isInteger(message.tabId)) {
    discoverPlaying(message.tabId, message.sources).then(() => respond({}), (error) => respond({ error: error.message }));
    return true;
  }
  if (sender.url !== chrome.runtime.getURL("popup.html") ||
    !["download", "qualities", "dismiss"].includes(message?.type) ||
    !Number.isInteger(message.tabId) || typeof message.mediaId !== "string") {
    return;
  }
  let action;
  if (message.type === "qualities") action = qualities(message.tabId, message.mediaId);
  else if (message.type === "dismiss") action = dismiss(message.tabId, message.mediaId, message.aliases);
  else action = download(message);
  action.then(
    respond,
    (error) => respond({ error: error.message })
  );
  return true;
});
