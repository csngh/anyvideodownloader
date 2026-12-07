import { isPrivate, session } from "./session.js";

const list = document.querySelector("#download-list");
const empty = document.querySelector("#downloads-empty");
const badge = document.querySelector("#download-count");
const progress = document.querySelector("#download-progress");
const bar = document.querySelector("#progress-bar");
const label = document.querySelector("#progress-label");
const clear = document.querySelector("#clear-downloads");
const listStartKey = "downloadsListStart";
let job;
let refreshPending;
let poll;
let listStart = 0;
let shown = [];

export function refreshActivity() {
  document.querySelector("#activity").hidden = progress.hidden && document.querySelector("#status").hidden;
}

function percentage(done, total) {
  return total > 0 ? Math.min(100, Math.max(0, Math.floor(100 * done / total))) : undefined;
}

function render(items) {
  shown = items;
  const assembling = job?.state === "assembling";
  const active = items.filter(({ state }) => state === "in_progress");
  const count = active.length + Number(assembling);
  badge.textContent = String(count);
  badge.hidden = count === 0;
  clear.hidden = !items.some(({ state }) => state !== "in_progress");
  empty.hidden = assembling || items.length > 0;
  const rows = items.map((item) => {
    const percent = percentage(item.bytesReceived, item.totalBytes);
    const detail = item.state === "complete" ? "Complete" : item.state === "interrupted" ? "Interrupted"
      : item.paused ? "Paused" : percent === undefined ? "Downloading…" : `Downloading · ${percent}%`;
    const filename = item.filename.split(/[\\/]/).pop() || "Download";
    return downloadRow(filename, detail, item.state === "complete" && item.exists ? item.id : undefined);
  });
  if (assembling) rows.unshift(downloadRow(job.filename, job.total ? `${job.done} of ${job.total} segments` : "Preparing…"));
  const focused = document.activeElement?.dataset.downloadId;
  list.replaceChildren(...rows);
  if (focused) list.querySelector(`button[data-download-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });

  const transfer = active.find((item) => !item.paused) || active[0];
  progress.hidden = !assembling && !transfer;
  if (!progress.hidden) {
    const percent = assembling ? percentage(job.done ?? 0, job.total) : percentage(transfer.bytesReceived, transfer.totalBytes);
    const phase = assembling ? (percent === 100 ? "Assembling…" : "Fetching segments…")
      : transfer.paused ? "Paused" : "Downloading…";
    label.textContent = percent !== undefined && phase !== "Assembling…" ? `${phase} ${percent}%` : phase;
    if (percent === undefined || phase === "Assembling…") bar.removeAttribute("value");
    else bar.value = percent;
  }
  refreshActivity();

  clearTimeout(poll);
  if (active.length) poll = setTimeout(refreshDownloads, 600);
}

function downloadRow(name, detail, id) {
  const row = document.createElement("li");
  const copy = document.createElement("div");
  const filename = document.createElement("span");
  const status = document.createElement("span");
  filename.className = "filename";
  filename.textContent = filename.title = name;
  status.className = "metadata";
  status.textContent = detail;
  copy.append(filename, status);
  row.append(copy);
  if (id !== undefined) {
    const show = document.createElement("button");
    show.type = "button";
    show.className = "secondary";
    show.textContent = "Show in folder";
    show.dataset.downloadId = id;
    row.append(show);
  }
  return row;
}

// The list shows what the extension saved since the browser last started or since the user
// cleared it, plus anything still transferring. Browser downloads are never erased.
function visible(item) {
  return item.state === "in_progress" || Date.parse(item.startTime) >= listStart;
}

export function refreshDownloads() {
  refreshPending ??= chrome.downloads.search({ orderBy: ["-startTime"] }).then((items) => {
    render(items.filter((item) => item.byExtensionId === chrome.runtime.id && item.incognito === isPrivate && visible(item)));
  }).catch(() => render([])).finally(() => { refreshPending = undefined; });
  return refreshPending;
}

export function setDownloadJob(value) {
  job = value;
  void refreshDownloads();
}

chrome.downloads.onCreated.addListener(refreshDownloads);
chrome.downloads.onChanged.addListener(refreshDownloads);
chrome.downloads.onErased.addListener(refreshDownloads);
list.addEventListener("click", (event) => {
  const action = event.target.closest("button[data-download-id]");
  if (action) chrome.downloads.show(Number(action.dataset.downloadId));
});

clear.addEventListener("click", async () => {
  listStart = Date.now();
  render(shown.filter(({ state }) => state === "in_progress"));
  await session.set({ [listStartKey]: listStart }).catch(() => {});
  document.querySelector("#downloads-tab").focus();
});

// Browser-session storage is wiped when the browser restarts, so the first popup of
// each browser session starts the list from that moment.
session.get(listStartKey).then(async (stored) => {
  listStart = Number(stored[listStartKey]);
  if (!listStart) {
    listStart = Date.now();
    await session.set({ [listStartKey]: listStart });
  }
  return refreshDownloads();
}).catch(() => {});
