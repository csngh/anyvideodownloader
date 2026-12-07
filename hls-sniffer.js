// Runs in the page world to recognize playlists the player has already fetched.
(() => {
  const maxPrefix = 64 * 1024;
  const isPlaylist = (text) => /^\s*#EXTM3U(?:\r?\n|$)/.test(text);

  function candidate(url, type, length) {
    if (!/^https?:\/\//i.test(url)) return false;
    const path = url.split(/[?#]/, 1)[0];
    const mime = type?.split(";", 1)[0].trim().toLowerCase();
    if (mime?.endsWith("mpegurl") || /\.m3u8$/i.test(path)) return true;
    if (Number(length) > 1024 * 1024 || /\.(?:m4s|cmfv|cmfa|ts|m2ts|aac|mp4|webm|mp3)$/i.test(path)) return false;
    return !mime || ["text/plain", "application/octet-stream", "binary/octet-stream", "application/binary"].includes(mime);
  }

  function report(url, text, complete) {
    if (!complete) text = text.slice(0, text.lastIndexOf("\n") + 1);
    if (isPlaylist(text)) window.postMessage({ type: "anyvideodownloader:hls-playlist", url, text }, location.origin);
  }

  async function checkFetch(response) {
    if (!response.ok || !response.body ||
      !candidate(response.url, response.headers.get("content-type"), response.headers.get("content-length"))) return;
    const reader = response.clone().body.getReader();
    const decoder = new TextDecoder();
    let remaining = maxPrefix;
    let prefix = "";
    let complete = false;
    try {
      while (remaining > 0) {
        const { done, value } = await reader.read();
        if (done) { complete = true; break; }
        const bytes = value.subarray(0, remaining);
        prefix += decoder.decode(bytes, { stream: true });
        remaining -= bytes.byteLength;
        if (!isPlaylist(prefix) && (prefix.trimStart().includes("\n") || prefix.trimStart().length >= 16)) return;
      }
      report(response.url, prefix, complete);
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  window.fetch = new Proxy(window.fetch, {
    apply(fetch, receiver, args) {
      const request = Reflect.apply(fetch, receiver, args);
      void request.then((response) => checkFetch(response).catch(() => {}), () => {});
      return request;
    }
  });

  XMLHttpRequest.prototype.send = new Proxy(XMLHttpRequest.prototype.send, {
    apply(send, xhr, args) {
      if (xhr instanceof XMLHttpRequest) {
        xhr.addEventListener("loadend", () => {
          if (xhr.status < 200 || xhr.status >= 300 ||
            !candidate(xhr.responseURL, xhr.getResponseHeader("content-type"), xhr.getResponseHeader("content-length"))) return;
          let prefix;
          let complete;
          if (xhr.responseType === "" || xhr.responseType === "text") {
            prefix = xhr.responseText.slice(0, maxPrefix);
            complete = xhr.responseText.length <= maxPrefix;
          } else if (xhr.responseType === "arraybuffer" && xhr.response) {
            prefix = new TextDecoder().decode(new Uint8Array(xhr.response, 0, Math.min(xhr.response.byteLength, maxPrefix)));
            complete = xhr.response.byteLength <= maxPrefix;
          }
          if (prefix) report(xhr.responseURL, prefix, complete);
        }, { once: true });
      }
      return Reflect.apply(send, xhr, args);
    }
  });
})();
