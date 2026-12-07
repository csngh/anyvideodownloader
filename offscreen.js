import { assembleHls, inspectHls } from "./hls.js";
import { createWorkspace } from "./hls-workspace.js";

const blobs = new Map();
let activeJobId;

async function revoke(url) {
  const workspace = blobs.get(url);
  if (!workspace) return;
  blobs.delete(url);
  URL.revokeObjectURL(url);
  await workspace.remove();
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.target !== "offscreen") return;
  if (message.type === "revoke") {
    revoke(message.url).catch(console.error).then(() => respond({}));
    return true;
  }
  if (message.type === "status") {
    respond({ activeJobId, busy: Boolean(activeJobId || blobs.size) });
    return;
  }
  if (message.type === "qualities") {
    inspectHls(message.url, message.origins).then(
      (variants) => respond({ variants }),
      (error) => respond({ error: error.message })
    );
    return true;
  }
  if (message.type !== "assemble") return;
  if (activeJobId || blobs.size) {
    respond({ error: "Wait for the current HLS download to finish, then try again." });
    return;
  }
  activeJobId = message.jobId;
  respond({ accepted: true });
  void assemble(message).catch(console.error).finally(() => { activeJobId = undefined; });
});

async function assemble(message) {
  const type = "hls-result";
  const { jobId, url, variantId, format, origins } = message;
  let lastProgressAt = 0;
  async function reportProgress(done, total) {
    const now = Date.now();
    if (done !== total && now - lastProgressAt < 500) return;
    lastProgressAt = now;
    await chrome.runtime.sendMessage({ type: "hls-progress", jobId, done, total }).catch(() => {});
  }
  let workspace;
  let blobUrl;
  try {
    workspace = await createWorkspace(jobId, format);
    const file = await assembleHls(url, variantId, format, origins, reportProgress, workspace);
    await workspace.clearInput();
    blobUrl = URL.createObjectURL(file);
    blobs.set(blobUrl, workspace);
    await chrome.runtime.sendMessage({ type, jobId, url: blobUrl });
  } catch (error) {
    if (blobUrl) await revoke(blobUrl).catch(console.error);
    else if (workspace) await workspace.remove().catch(console.error);
    await chrome.runtime.sendMessage({
      type, jobId, error: error.name === "QuotaExceededError"
        ? "Brave ran out of browser storage for this download." : error.message
    });
  }
}
