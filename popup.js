import { describeHls, readHlsPreview } from "./hls.js";
import { downloadFilename, isBlocked } from "./media.js";
import { readPreviews } from "./previews.js";
import { onSessionChanged, session } from "./session.js";
import { loadPreferences } from "./preferences.js";
import { refreshActivity, refreshDownloads, setDownloadJob } from "./downloads-view.js";

const mediaBrowser = document.querySelector("#media-browser");
const list = document.querySelector("#media");
const others = document.querySelector("#other-streams");
const otherCount = document.querySelector("#other-count");
const renditions = document.querySelector("#renditions");
const empty = document.querySelector("#empty");
const emptyTitle = document.querySelector("#empty-title");
const emptyNote = document.querySelector("#empty-note");
const status = document.querySelector("#status");
const options = document.querySelector("#stream-options");
const streamName = document.querySelector("#stream-name");
const closeOptions = document.querySelector("#close-options");
const quality = document.querySelector("#quality");
const format = document.querySelector("#format");
const saveStream = document.querySelector("#save-stream");
const nameField = document.querySelector("#name-field");
const saveName = document.querySelector("#save-name");
const card = document.querySelector("#media-card");
const thumbnail = document.querySelector("#thumbnail");
const detectedStatus = document.querySelector("#detected-status");
const detectedCount = document.querySelector("#detected-count");
const detectedTab = document.querySelector("#detected-tab");
const downloadsTab = document.querySelector("#downloads-tab");
const settings = document.querySelector("#settings");
let preferences = { quality: "highest", format: "mp4", renditions: false };
const menu = document.querySelector("#row-menu");
const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
let busyId;
let selectedId;
let mainStreamId;
let previews = new Map();
let duplicateIds = new Map();
const descriptions = new Map();
const streamFrames = new Map();
const names = new Map();
const downloadStarted = "Added to Downloads.";
const playlistInfo = (item) => item.playlist || descriptions.get(item.id);

function displayName(item, fileFormat = "mp4") {
  return downloadFilename(item, { title: previewFor(item)?.title, name: names.get(item.id), format: fileFormat });
}

function previewFor(item) {
  const preview = previews.get(item.id);
  return preview?.exact || item.id === mainStreamId ? preview : undefined;
}

function makeThumbnail(item) {
  const element = thumbnail.content.firstElementChild.cloneNode(true);
  const preview = previewFor(item);
  const stream = streamFrames.get(item.id);
  const seconds = preview?.duration || stream?.duration || playlistInfo(item)?.duration;
  if (seconds >= 1) {
    const time = element.querySelector(".duration");
    const whole = Math.floor(seconds);
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor(whole % 3600 / 60);
    const remainder = String(whole % 60).padStart(2, "0");
    time.textContent = hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
    time.hidden = false;
  }
  const url = preview?.image || stream?.image || preview?.poster;
  if (!url) return element;
  const image = document.createElement("img");
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => {
    if (preview?.poster && image.src !== preview.poster) image.src = preview.poster;
    else image.remove();
  });
  image.src = url;
  element.append(image);
  return element;
}

function formatSize(bytes) {
  const mib = bytes / 1024 ** 2;
  return mib >= 1 ? `${sizeFormat.format(mib)} MiB` : `${sizeFormat.format(bytes / 1024)} KiB`;
}

function setStatus(message, failed = false) {
  status.hidden = !message;
  status.textContent = message;
  status.toggleAttribute("data-error", failed);
  refreshActivity();
}

function uniquePlayers(items) {
  const visible = [];
  const groups = new Map();
  duplicateIds = new Map();
  for (const item of items) {
    const preview = previews.get(item.id);
    if (!preview?.playerKey) {
      visible.push(item);
      continue;
    }
    const key = JSON.stringify([preview.playerKey, item.kind, item.filename]);
    if (!groups.has(key)) {
      groups.set(key, { slot: visible.length, items: [] });
      visible.push(item);
    }
    groups.get(key).items.push(item);
  }
  for (const { slot, items } of groups.values()) {
    if (items.length < 2) continue;
    const distinctSizes = new Set(items.map(({ bytes }) => bytes).filter(Boolean));
    if (distinctSizes.size > 1) {
      visible.push(...items.slice(1));
      continue;
    }
    const primary = items.find(({ id }) => id === selectedId || id === busyId) ||
      items.find(({ id }) => previews.get(id)?.current) || items[0];
    visible[slot] = primary;
    duplicateIds.set(primary.id, items.filter(({ id }) => id !== primary.id).map(({ id }) => id));
  }
  return visible;
}

function groupItems(items) {
  const hls = items.filter(({ kind }) => kind === "HLS");
  const verified = hls.filter((item) => playlistInfo(item)?.master);
  const probable = hls.filter((item) => !playlistInfo(item) &&
    /^(?:master|multivariant)(?:[-_].*)?\.ts$/i.test(item.filename));
  const masters = verified.length ? verified : probable.length === 1 ? probable : [];
  const masterIds = new Set(masters.map(({ id }) => id));
  const masterFrames = new Set(masters.map(({ frameId }) => frameId ?? 0));
  const hlsFrames = new Set(hls.map(({ frameId }) => frameId ?? 0));
  const links = new Map(hls.flatMap((item) => playlistInfo(item)?.links || []));
  const extra = [];
  const main = [];
  const labels = new Map();
  for (const item of items) {
    const linked = links.get(item.url.split("#", 1)[0]);
    if (linked === "Initialization segment") continue;
    if (masterIds.has(item.id)) {
      labels.set(item.id, verified.length ? "HLS · Main playlist" : "HLS · Likely main playlist");
      continue;
    }
    const frameId = item.frameId ?? 0;
    const suspectedInit = item.kind === "Video" && hlsFrames.has(frameId) &&
      /^(?:init|initialization)(?:[_.-]|\d).*\.mp4$|^init\.mp4$/i.test(item.filename);
    if (suspectedInit || (item.kind === "HLS" && (linked || masterFrames.has(frameId)))) {
      extra.push(item);
      labels.set(item.id, suspectedInit ? "Possible initialization segment" : linked || "Other HLS playlist");
    } else {
      main.push(item);
    }
  }
  return { main: [...masters, ...main], extra, labels, primary: masters.length === 1 ? masters[0] : hls.length === 1 ? hls[0] : undefined };
}

function render(items) {
  const focusedId = document.activeElement?.dataset.mediaId;
  const focusedAction = document.activeElement?.dataset.action;
  const { main, extra, labels, primary } = groupItems(uniquePlayers(items));
  mainStreamId = primary?.id;
  empty.hidden = main.length + extra.length > 0;
  const videos = main.filter(({ kind }) => kind !== "Audio").length;
  const audio = main.length - videos;
  detectedCount.textContent = main.length
    ? audio ? `${main.length} media ${main.length === 1 ? "item" : "items"} detected`
      : `${videos} ${videos === 1 ? "video" : "videos"} detected`
    : "No media detected";
  detectedStatus.toggleAttribute("data-present", main.length > 0);
  emptyTitle.textContent = "No media detected";
  emptyNote.hidden = false;
  const selected = [...main, ...extra].find(({ id }) => id === selectedId);
  if (!selected) selectedId = undefined;
  options.hidden = !selected;
  if (selected) {
    options.dataset.kind = selected.kind === "HLS" ? "hls" : "direct";
    streamName.textContent = displayName(selected, format.value);
    streamName.title = streamName.textContent;
  }
  for (const control of [quality, format, saveStream, saveName]) control.disabled = Boolean(busyId);
  function makeRow(item) {
    const row = card.content.firstElementChild.cloneNode(true);
    row.prepend(makeThumbnail(item));
    const isHls = item.kind === "HLS";
    const selected = item.id === selectedId;
    const fileFormat = selected && isHls ? format.value : preferences.format;
    const name = row.querySelector(".filename");
    name.title = displayName(item, fileFormat);
    name.textContent = name.title;
    const label = labels.get(item.id) || item.kind;
    const protocol = row.querySelector(".protocol");
    protocol.textContent = ({
      "Audio track": "Audio", "Video track": "Video", "Quality rendition": "Rendition", Subtitles: "CC"
    })[label] || item.kind;
    protocol.hidden = item.kind === "Video";
    const details = row.querySelector(".metadata");
    const height = playlistInfo(item)?.height;
    const resolution = isHls && selected
      ? quality.selectedOptions[0]?.textContent.match(/^\d+p/)?.[0]
      : isHls && height && preferences.quality === "highest" ? `${height}p` : "";
    const container = (isHls ? fileFormat : item.filename.match(/\.([a-z0-9]{1,6})$/i)?.[1])?.toUpperCase();
    details.textContent = [resolution, container || label, item.bytes && formatSize(item.bytes)].filter(Boolean).join(" · ");
    row.title = [label, item.host].join(" · ");
    for (const button of row.querySelectorAll("button")) {
      const { action } = button.dataset;
      button.dataset.mediaId = item.id;
      button.disabled = Boolean(busyId);
      button.setAttribute("aria-label", `${action === "download" ? "Download" : "More actions for"} ${name.title}`);
      if (action === "download") button.hidden = item.kind === "DASH";
    }
    row.querySelector(".unavailable").hidden = item.kind !== "DASH";
    return row;
  }
  list.replaceChildren(...main.map(makeRow));
  renditions.replaceChildren(...extra.map(makeRow));
  others.hidden = !extra.length;
  otherCount.textContent = String(extra.length);
  if (extra.some(({ id }) => id === selectedId || id === focusedId)) others.open = true;
  if (focusedId) focusItem(focusedId, focusedAction);
}

function focusItem(id, action = "menu") {
  if (id) mediaBrowser.querySelector(`button[data-media-id="${CSS.escape(id)}"][data-action="${CSS.escape(action)}"]`)?.focus();
}

function revealItem(id) {
  const row = mediaBrowser.querySelector(`button[data-media-id="${CSS.escape(id)}"]`)?.closest(".media-card");
  if (!row) return;
  const viewport = mediaBrowser.getBoundingClientRect();
  const { top, bottom } = row.getBoundingClientRect();
  if (top < viewport.top) mediaBrowser.scrollTop += top - viewport.top;
  else if (bottom > viewport.bottom) mediaBrowser.scrollTop += bottom - viewport.bottom;
}

function qualityLabel(variant) {
  const bitrate = variant.bandwidth > 0 ? `${sizeFormat.format(variant.bandwidth / 1e6)} Mb/s` : "";
  const resolution = variant.resolution ? `${variant.resolution}p` : "";
  return [resolution, bitrate].filter(Boolean).join(" · ") || "Original quality";
}

function switchTab(tab, focus = false) {
  for (const button of [detectedTab, downloadsTab]) {
    const active = button === tab;
    button.setAttribute("aria-selected", active);
    button.tabIndex = active ? 0 : -1;
    document.getElementById(button.getAttribute("aria-controls")).hidden = !active;
  }
  if (tab === downloadsTab) void refreshDownloads();
  if (focus) tab.focus();
}

for (const tab of [detectedTab, downloadsTab]) {
  tab.addEventListener("click", () => switchTab(tab));
  tab.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    switchTab(event.key === "Home" ? detectedTab : event.key === "End" ? downloadsTab
      : tab === detectedTab ? downloadsTab : detectedTab, true);
  });
}
settings.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage().catch((error) => setStatus(error.message, true));
});

async function start() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!Number.isInteger(tab?.id)) throw new Error("No active browser tab found.");
  if (isBlocked(tab.url)) {
    detectedCount.textContent = "Not available on this site";
    emptyTitle.textContent = "Downloads are not available on this site.";
    emptyNote.hidden = true;
    return;
  }
  const key = `tab:${tab.id}`;
  let items = [];
  let changes = 0;
  let hlsChanges = 0;
  let documentId;
  let previewIds;
  let previewRequest = 0;
  let previewTimer;
  let inspection;
  let latestOrigins = [];
  let menuItem;
  const attemptedFrames = new Set();
  preferences = await loadPreferences();
  others.open = preferences.renditions;
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local" || !changes.preferences) return;
    preferences = await loadPreferences();
    others.open = preferences.renditions;
    render(items);
  });

  function updateItems(state) {
    items = state?.items || [];
    latestOrigins = state?.origins || [];
    if (documentId !== state?.documentId) {
      documentId = state?.documentId;
      previews = new Map();
      descriptions.clear();
      streamFrames.clear();
      names.clear();
      attemptedFrames.clear();
      others.open = preferences.renditions;
    }
    render(items);
    const ids = `${documentId || ""}:${items.map(({ id, playlist }) => `${id}:${Boolean(playlist)}`).join(",")}`;
    if (ids === previewIds) return;
    previewIds = ids;
    const request = ++previewRequest;
    clearTimeout(previewTimer);
    inspection?.abort();
    previewTimer = setTimeout(() => {
      const currentItems = items;
      const controller = new AbortController();
      inspection = controller;
      async function inspectPlaylists() {
        const queue = currentItems.filter(({ id, kind, playlist }) => kind === "HLS" && !playlist && !descriptions.has(id));
        async function scan() {
          while (queue.length && !controller.signal.aborted) {
            const item = queue.shift();
            const description = await describeHls(item.url, controller.signal).catch(() => null);
            if (controller.signal.aborted) return;
            descriptions.set(item.id, description);
            if (description?.master) render(items);
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, queue.length) }, scan));
      }

      const page = readPreviews(tab.id, currentItems).then((result) => {
        if (request === previewRequest) {
          previews = result.previews;
          render(items);
          if (result.sources.length) {
            void chrome.runtime.sendMessage({ type: "discover-playing", tabId: tab.id, sources: result.sources })
              .catch(() => {});
          }
        }
      });
      void Promise.allSettled([page, inspectPlaylists()]).then(async () => {
        if (request !== previewRequest) return;
        render(items);
        const item = items.find(({ id }) => id === mainStreamId);
        if (!item || streamFrames.has(item.id) || attemptedFrames.has(item.id)) return;
        const preview = previewFor(item);
        if (preview?.image || preview?.poster) return;
        attemptedFrames.add(item.id);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const frame = await readHlsPreview(item.url, latestOrigins, signal).catch(() => null);
        if (controller.signal.aborted) attemptedFrames.delete(item.id);
        if (!frame || request !== previewRequest) return;
        streamFrames.set(item.id, frame);
        render(items);
      });
    }, 100);
  }
  function showHls(job, initial = false) {
    setDownloadJob(job);
    if (job?.tabId !== tab.id || (initial && !items.some(({ id }) => id === job.mediaId))) return;
    busyId = job.state === "assembling" ? job.mediaId : undefined;
    render(items);
    if (busyId) {
      setStatus(job.total ? `Fetched ${job.done} of ${job.total} segments…` : "Fetching and assembling the HLS stream…");
    }
    else if (job.state === "error") setStatus(job.error, true);
    else setStatus(downloadStarted);
  }

  onSessionChanged((updates) => {
    if (key in updates) {
      changes++;
      updateItems(updates[key].newValue);
    }
    if (updates.hlsJob) {
      hlsChanges++;
      showHls(updates.hlsJob.newValue);
    }
  });
  const { [key]: state, hlsJob } = await session.get([key, "hlsJob"]);
  void refreshDownloads();
  if (!changes) {
    updateItems(state);
  }
  if (!hlsChanges) {
    showHls(hlsJob, true);
    if (hlsJob?.state === "assembling" && busyId === hlsJob.mediaId) {
      void chrome.runtime.sendMessage({ type: "hls-status", jobId: hlsJob.id }).then((status) => {
        if (!status?.active && !hlsChanges) {
          showHls({ ...hlsJob, state: "error", error: "The previous HLS download stopped. Try saving again." });
        }
      }).catch(() => {});
    }
  }

  async function send(type, mediaId, extra = {}) {
    const result = await chrome.runtime.sendMessage({ type, tabId: tab.id, mediaId, ...extra });
    if (result?.error) throw new Error(result.error);
    return result;
  }

  async function save(item, extra) {
    busyId = item.id;
    render(items);
    setStatus(item.kind === "HLS" ? "Fetching and assembling the HLS stream…" : "Starting download…");
    let queued = false;
    try {
      const result = await send("download", item.id, extra);
      queued = result?.queued === true;
      if (!queued) {
        if (!Number.isInteger(result?.id)) throw new Error("The browser did not start the download.");
        setStatus(downloadStarted);
        void refreshDownloads();
      }
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      if (!queued) {
        busyId = undefined;
        render(items);
      }
      if (!queued && document.activeElement === document.body) focusItem(item.id, "download");
    }
  }

  async function variantsFor(item) {
    const { variants } = await send("qualities", item.id);
    if (!variants?.length) throw new Error("The stream has no available HLS qualities.");
    if (!items.some(({ id }) => id === item.id)) throw new Error("This stream is no longer listed.");
    return variants;
  }

  function preferredIndex(variants) {
    return preferences.quality === "lowest" ? variants.length - 1 : 0;
  }

  function saveWith(item, variantId, format) {
    return save(item, { variantId, format, title: previewFor(item)?.title, name: names.get(item.id) });
  }

  async function quickSave(item) {
    if (item.kind !== "HLS" || selectedId === item.id) return saveWith(item, quality.value, format.value);
    busyId = item.id;
    render(items);
    setStatus("Reading available HLS qualities…");
    try {
      const variants = await variantsFor(item);
      const variant = variants[preferredIndex(variants)];
      await saveWith(item, variant.id, variant.mp4Only ? "mp4" : preferences.format);
    } catch (error) {
      busyId = undefined;
      render(items);
      setStatus(error.message, true);
      focusItem(item.id, "download");
    }
  }

  async function runMenuAction(item, action) {
    if (action === "dismiss") {
      try { await send("dismiss", item.id, { aliases: duplicateIds.get(item.id) }); }
      catch (error) { setStatus(error.message, true); }
      return;
    }
    const sameItem = selectedId === item.id;
    nameField.hidden = action !== "edit";
    try {
      if (item.kind === "HLS" && !sameItem) {
        selectedId = undefined;
        busyId = item.id;
        render(items);
        setStatus("Reading available HLS qualities…");
        const variants = await variantsFor(item);
        quality.replaceChildren(...variants.map((variant) => {
          const option = new Option(qualityLabel(variant), variant.id);
          option.dataset.mp4Only = String(variant.mp4Only);
          return option;
        }));
        quality.selectedIndex = preferredIndex(variants);
        format.value = preferences.format;
        updateFormats();
      }
      selectedId = item.id;
      saveName.value = names.get(item.id) ?? displayName(item, format.value);
      setStatus("");
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      busyId = undefined;
      render(items);
      if (!selectedId) {
        focusItem(item.id);
      } else {
        revealItem(item.id);
        if (action === "edit") {
          saveName.focus();
          saveName.select();
        } else if (item.kind === "HLS") {
          quality.focus();
        } else {
          saveStream.focus();
        }
      }
    }
  }

  mediaBrowser.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-media-id]");
    if (!button || busyId) return;
    const item = items.find(({ id }) => id === button.dataset.mediaId);
    if (!item) return;
    if (button.dataset.action === "download") {
      void quickSave(item);
      return;
    }

    if (menu.matches(":popover-open")) menu.hidePopover();
    menuItem = item.id;
    for (const action of menu.querySelectorAll("button")) {
      action.hidden = item.kind === "DASH" && action.dataset.action !== "dismiss";
    }
    const anchor = button.getBoundingClientRect();
    menu.showPopover();
    const { width, height } = menu.getBoundingClientRect();
    menu.style.inset = `${anchor.bottom + height < innerHeight - 5 ? anchor.bottom + 3 : Math.max(5, anchor.top - height - 3)}px auto auto ${Math.max(5, anchor.right - width)}px`;
    button.setAttribute("aria-expanded", "true");
    menu.querySelector("button:not([hidden])").focus();
  });
  menu.addEventListener("toggle", () => {
    if (!menu.matches(":popover-open")) {
      for (const button of mediaBrowser.querySelectorAll('.more[aria-expanded="true"]')) {
        button.setAttribute("aria-expanded", "false");
      }
    }
  });
  menu.addEventListener("click", (event) => {
    const action = event.target.closest("button")?.dataset.action;
    const item = items.find(({ id }) => id === menuItem);
    if (!action || !item || busyId) return;
    menu.hidePopover();
    void runMenuAction(item, action);
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      focusItem(menuItem);
    } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const buttons = [...menu.querySelectorAll("button:not([hidden])")];
      const current = buttons.indexOf(document.activeElement);
      buttons[(current + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length]?.focus();
    }
  });

  closeOptions.addEventListener("click", () => {
    const id = selectedId;
    selectedId = undefined;
    render(items);
    focusItem(id);
  });

  function updateFormats() {
    const mp4Only = quality.selectedOptions[0]?.dataset.mp4Only === "true";
    format.querySelector('option[value="ts"]').disabled = mp4Only;
    if (mp4Only && format.value === "ts") format.value = "mp4";
  }
  quality.addEventListener("change", () => {
    updateFormats();
    render(items);
  });
  format.addEventListener("change", () => render(items));
  saveName.addEventListener("input", () => {
    if (!selectedId) return;
    names.set(selectedId, saveName.value);
    render(items);
  });

  options.addEventListener("submit", (event) => {
    event.preventDefault();
    const item = items.find(({ id }) => id === selectedId);
    if (item && !busyId) void saveWith(item, quality.value, format.value);
  });
}

start().catch((error) => {
  empty.hidden = true;
  setStatus(error.message, true);
});
