window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== location.origin ||
    event.data?.type !== "anyvideodownloader:hls-playlist" || typeof event.data.url !== "string" ||
    typeof event.data.text !== "string") return;
  void chrome.runtime.sendMessage({
    type: "detected-hls", url: event.data.url, text: event.data.text.slice(0, 64 * 1024)
  }).catch(() => {});
});
