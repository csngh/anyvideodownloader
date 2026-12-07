import { mediaAddress } from "./media.js";

const parallelSegments = 4;

class RetryableFetchError extends Error {}
class HlsAccessError extends Error {}

function mediaUrl(value, base, origins) {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("The playlist contains an unsupported URL.");
  }
  if (base && !origins.has(url.origin)) {
    throw new Error(`The playlist uses a media host (${url.hostname}) Brave hasn't seen in this tab. Play the stream for a few seconds, then try again.`);
  }
  return url;
}

async function openResource(url, signal, resource) {
  let response;
  try {
    response = await fetch(url, {
      signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      cache: resource === "playlist" ? "no-store" : "default"
    });
  } catch {
    throw new RetryableFetchError("Could not read the HLS stream without signing in or following a redirect.");
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 403) {
      throw new HlsAccessError(`The HLS server denied the ${resource} request (HTTP 403).`);
    }
    const ErrorType = response.status === 408 || response.status === 429 || response.status >= 500
      ? RetryableFetchError : Error;
    throw new ErrorType(`The HLS server refused the request (HTTP ${response.status}).`);
  }
  return response.body.getReader();
}

async function streamResource(url, signal, append, resource = "media segment") {
  const reader = await openResource(url, signal, resource);
  try {
    while (true) {
      const { done, value } = await reader.read().catch(() => {
        throw new RetryableFetchError("The HLS connection closed before the response finished.");
      });
      if (done) return;
      await append(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function retryRequest(signal, operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!(error instanceof RetryableFetchError) || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 350 * 2 ** attempt));
    }
  }
}

function fetchResource(url, signal, limit = Infinity, resource = "media segment") {
  return retryRequest(signal, async () => {
    const parts = [];
    let bytes = 0;
    await streamResource(url, signal, (value) => {
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("This HLS preview resource is too large.");
      parts.push(value);
    }, resource);
    return parts;
  });
}

async function stageResource(url, signal, directory, name) {
  const file = await directory.getFileHandle(name, { create: true });
  await retryRequest(signal, async () => {
    const writer = await file.createWritable();
    try {
      await streamResource(url, signal, (value) => writer.write(value));
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
  });
  return file.getFile();
}

async function stageBatch(paths, controller, read) {
  let failure;
  const files = await Promise.all(paths.map(async (path) => {
    try {
      return await read(path);
    } catch (error) {
      failure ??= error;
      controller.abort();
      return null;
    }
  }));
  if (failure) throw failure;
  return files;
}

function attributes(line) {
  const value = line.slice(line.indexOf(":") + 1);
  const pairs = [...value.matchAll(/(?:^|,)\s*([A-Z-]+)=("[^"]*"|[^,]*)/g)];
  return new Map(pairs.map(([, key, field]) => [key, field.replace(/^"|"$/g, "")]));
}

function getVariants(lines, url, origins) {
  const variants = [];
  const audioTracks = lines.filter((line) => line.startsWith("#EXT-X-MEDIA:"))
    .map((line) => ({ line, fields: attributes(line) }))
    .filter(({ fields }) => fields.get("TYPE") === "AUDIO");
  let blockedHost = false;
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const fields = attributes(line);
    const uri = lines[index + 1];
    if (fields.has("VIDEO") || !uri || uri.startsWith("#")) continue;
    const group = fields.get("AUDIO");
    const tracks = audioTracks.filter(({ fields }) => fields.get("GROUP-ID") === group);
    const audio = group && (tracks.find(({ fields }) => fields.get("DEFAULT") === "YES") || tracks[0]);
    if (group && !audio) continue;
    try {
      const videoUrl = mediaUrl(uri, url, origins);
      const audioUri = audio && audio.fields.get("URI");
      const audioUrl = audioUri ? mediaUrl(audioUri, url, origins) : null;
      const bandwidth = Number(fields.get("BANDWIDTH")) || 0;
      const resolution = fields.get("RESOLUTION")?.match(/^\d{1,5}x(\d{1,5})$/)?.[1] || null;
      const codecs = fields.get("CODECS") || "";
      variants.push({
        id: JSON.stringify([mediaAddress(videoUrl, /\.m3u8$/i.test(videoUrl.pathname)), group ?? null, bandwidth, resolution, codecs]),
        videoUrl, audioUrl, line,
        audioLine: audioUrl ? audio.line : null,
        bandwidth, resolution, codecs
      });
    } catch { blockedHost = true; }
  }
  if (!variants.length) {
    throw new Error(blockedHost
      ? "No quality uses a media host Brave has seen in this tab. Play the stream for a few seconds, then try again."
      : "This HLS master playlist has no supported quality or audio group.");
  }
  return variants.sort((a, b) => b.bandwidth - a.bandwidth);
}

async function readPlaylist(url, signal, { requireClear = true, preview = false } = {}) {
  const parts = await fetchResource(url, signal, preview ? 1024 * 1024 : Infinity, "playlist");
  const text = await new Blob(parts).text();
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error("The server did not return an HLS playlist.");
  if (requireClear && lines.some((line) => /^#EXT-X-(?:SESSION-KEY|KEY):/.test(line) &&
    !/^#EXT-X-KEY:METHOD=NONE$/.test(line))) {
    throw new Error("Encrypted HLS streams are unsupported.");
  }
  return lines;
}

export async function describeHls(input, signal) {
  const url = mediaUrl(input);
  const lines = await readPlaylist(url, AbortSignal.any([signal, AbortSignal.timeout(4500)]), { requireClear: false, preview: true });
  return describePlaylist(lines, url);
}

export function describePlaylist(lines, url) {
  const links = [];
  let master = false;
  let height = 0;
  for (const [index, line] of lines.entries()) {
    let target;
    let kind;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      master = true;
      const resolution = attributes(line).get("RESOLUTION")?.match(/^\d{1,5}x(\d{1,5})$/);
      if (resolution) height = Math.max(height, Number(resolution[1]));
      target = lines[index + 1];
      kind = "Quality rendition";
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const fields = attributes(line);
      target = fields.get("URI");
      kind = { AUDIO: "Audio track", VIDEO: "Video track", SUBTITLES: "Subtitles" }[fields.get("TYPE")];
    } else if (line.startsWith("#EXT-X-MAP:")) {
      target = attributes(line).get("URI");
      kind = "Initialization segment";
    }
    if (!target || target.startsWith("#") || !kind) continue;
    try {
      const address = mediaUrl(new URL(target, url));
      address.hash = "";
      links.push([address.href, kind]);
    } catch { /* Skip invalid or non-web playlist references. */ }
  }
  return { master, links: [...new Map(links)].slice(0, 128), height, duration: playlistDuration(lines) };
}

function playlistDuration(lines) {
  if (!lines.includes("#EXT-X-ENDLIST")) return undefined;
  return lines.reduce((sum, line) => {
    if (!line.startsWith("#EXTINF:")) return sum;
    const seconds = Number.parseFloat(line.slice("#EXTINF:".length));
    return Number.isFinite(seconds) && seconds > 0 ? sum + seconds : sum;
  }, 0) || undefined;
}

export async function readHlsPreview(input, observedOrigins, signal) {
  let url = mediaUrl(input);
  const origins = new Set([url.origin, ...observedOrigins]);
  let lines = await readPlaylist(url, signal, { preview: true });
  if (lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:"))) {
    const variants = getVariants(lines, url, origins);
    const variant = variants.findLast(({ resolution, codecs }) =>
      resolution || /(?:avc[13]|hvc1|hev1|vp0[89]|av01)/i.test(codecs)
    ) || variants.at(-1);
    url = variant.videoUrl;
    lines = await readPlaylist(url, signal, { preview: true });
  }

  const [first] = getSegments(lines);
  const firstIndex = lines.indexOf(first);
  const headers = lines.slice(0, firstIndex);
  const map = headers.findLast((line) => line.startsWith("#EXT-X-MAP:"));
  const fields = map ? attributes(map) : new Map();
  const duration = playlistDuration(lines);
  if (fields.has("BYTERANGE") || headers.some((line) => line.startsWith("#EXT-X-BYTERANGE:"))) return { duration };
  const segment = mediaUrl(first, url, origins);
  const init = fields.has("URI") ? mediaUrl(fields.get("URI"), url, origins) : null;
  const maxPreviewBytes = 8 * 1024 * 1024;
  const resources = init ? [init, segment] : [segment];
  const data = await Promise.all(resources.map((resource) => fetchResource(resource, signal, maxPreviewBytes)));
  const { frameFromBlob } = await import("./hls-mp4.js");
  const image = await frameFromBlob(new Blob(data.flat()), signal);
  return { image, duration };
}

function getSegments(lines) {
  if (!lines.includes("#EXT-X-ENDLIST")) throw new Error("Live HLS streams are unsupported.");
  if (lines.some((line) => /^#EXT-X-(?:I-FRAMES-ONLY|GAP)(?::|$)/.test(line))) {
    throw new Error("HLS playlists with only keyframes or missing segments are unsupported.");
  }

  const segments = [];
  let expectingSegment = false;
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      expectingSegment = true;
    } else if (!line.startsWith("#")) {
      if (!expectingSegment) throw new Error("The HLS playlist has an invalid segment entry.");
      segments.push(line);
      expectingSegment = false;
    }
  }
  if (expectingSegment || !segments.length) throw new Error("The HLS playlist has no complete segment list.");
  return segments;
}

function needsMp4(lines) {
  return lines.some((line) => /^#EXT-X-(?:MAP|BYTERANGE|DISCONTINUITY)(?::|$)/.test(line));
}

export async function inspectHls(input, observedOrigins) {
  const url = mediaUrl(input);
  const origins = new Set([url.origin, ...observedOrigins]);
  const lines = await readPlaylist(url);
  if (!lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:"))) {
    getSegments(lines);
    return [{ id: "", bandwidth: 0, resolution: null, mp4Only: needsMp4(lines) }];
  }
  return getVariants(lines, url, origins).map(({ id, bandwidth, resolution, audioUrl }) =>
    ({ id, bandwidth, resolution, mp4Only: Boolean(audioUrl) }));
}

async function selectedPlaylist(root, variantId, origins, signal) {
  let url = root;
  let lines = await readPlaylist(root, signal);
  let variant;
  if (lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:"))) {
    variant = getVariants(lines, root, origins).find(({ id }) => id === variantId);
    if (!variant) throw new Error("This quality is no longer available. Open the HLS options again.");
    url = variant.videoUrl;
    lines = await readPlaylist(url, signal);
  } else if (variantId) {
    throw new Error("This playlist changed. Open the HLS options again.");
  }
  return { url, lines, variant };
}

function initializationUrls(lines, base, origins) {
  return lines.filter((line) => line.startsWith("#EXT-X-MAP:")).map((line) => {
    const uri = attributes(line).get("URI");
    if (!uri) throw new Error("The playlist has an invalid MP4 initialization section.");
    return mediaUrl(uri, base, origins).href;
  });
}

function renewedSegments(root, variantId, origins, signal) {
  let refresh;
  return async (original, read) => {
    const url = new URL(original);
    try {
      return await read(url);
    } catch (error) {
      if (!(error instanceof HlsAccessError) || signal.aborted) throw error;
      // Only retry when a fresh playlist actually advertises a replacement
      // for this same resource. Keep all access parameters on the request.
      refresh ??= (async () => {
        const { url, lines, variant } = await selectedPlaylist(root, variantId, origins, signal);
        const lists = [{ url, lines }];
        if (variant?.audioUrl) lists.push({ url: variant.audioUrl, lines: await readPlaylist(variant.audioUrl, signal) });
        const resources = new Map();
        for (const playlist of lists) {
          const files = getSegments(playlist.lines).map((path) => mediaUrl(path, playlist.url, origins).href);
          files.push(...initializationUrls(playlist.lines, playlist.url, origins));
          for (const file of files) {
            const key = mediaAddress(file, true);
            if (!resources.has(key)) resources.set(key, file);
            else if (resources.get(key) !== file) resources.set(key, null);
          }
        }
        return resources;
      })().catch(() => null);
      const replacement = (await refresh)?.get(mediaAddress(url, true));
      if (!replacement || replacement === url.href) throw error;
      return read(new URL(replacement));
    }
  };
}

export async function assembleHls(input, variantId, format, observedOrigins, reportProgress, workspace) {
  const controller = new AbortController();
  const { signal } = controller;
  const root = mediaUrl(input);
  const origins = new Set([root.origin, ...observedOrigins]);
  const { url, lines, variant } = await selectedPlaylist(root, variantId, origins, signal);
  const segments = getSegments(lines).map((segment) => mediaUrl(segment, url, origins));
  const stageSegment = renewedSegments(root, variantId, origins, signal);
  if (format !== "mp4" && (variant?.audioUrl || needsMp4(lines))) {
    throw new Error("This stream needs MP4. Change the file format and try again.");
  }
  if (format === "mp4") {
    const playlistFiles = new Map([[url.href, lines.join("\n")]]);
    const resources = new Set([...segments.map((segment) => segment.href), ...initializationUrls(lines, url, origins)]);
    if (variant?.audioUrl) {
      const audio = await readPlaylist(variant.audioUrl, signal);
      const audioSegments = getSegments(audio);
      for (const segment of audioSegments) resources.add(mediaUrl(segment, variant.audioUrl, origins).href);
      for (const entry of initializationUrls(audio, variant.audioUrl, origins)) resources.add(entry);
      playlistFiles.set(variant.audioUrl.href, audio.join("\n"));
      playlistFiles.set(root.href, ["#EXTM3U", variant.audioLine, variant.line, url.href].join("\n"));
    }
    const { packageMp4 } = await import("./hls-mp4.js");
    let fetched = 0;
    const staged = new Map();
    const simpleTransportStream = !variant?.audioUrl && !needsMp4(lines);
    const expected = {
      duration: playlistDuration(lines),
      audio: Boolean(variant?.audioUrl),
      video: Boolean(variant?.audioUrl || variant?.resolution ||
        /(?:avc[13]|hvc1|hev1|vp0[89]|av01)/i.test(variant?.codecs || ""))
    };
    function readBlob(path) {
      if (!staged.has(path)) {
        const name = String(staged.size);
        const resource = stageSegment(path, (source) => stageResource(source, signal, workspace.input, name)).then(async (file) => {
          await reportProgress(++fetched, resources.size);
          return file;
        });
        staged.set(path, resource);
      }
      return staged.get(path);
    }
    try {
      if (simpleTransportStream) {
        const paths = [...resources];
        for (let index = 0; index < paths.length; index += parallelSegments) {
          await stageBatch(paths.slice(index, index + parallelSegments), controller, readBlob);
        }
      }
      return await packageMp4(variant?.audioUrl ? root : url, playlistFiles, resources, expected, signal,
        readBlob, workspace.output);
    } finally {
      controller.abort();
      await Promise.allSettled(staged.values());
    }
  }
  const writer = await workspace.output.createWritable();
  try {
    for (let index = 0; index < segments.length; index += parallelSegments) {
      const batch = segments.slice(index, index + parallelSegments);
      let next = index;
      const files = await stageBatch(batch, controller, (segment) => {
        const name = String(next++);
        return stageSegment(segment, (source) => stageResource(source, signal, workspace.input, name));
      });
      for (const file of files) {
        const header = new Uint8Array(await file.slice(0, 377).arrayBuffer());
        if (file.size < 3 * 188 || file.size % 188 || header[0] !== 0x47 || header[188] !== 0x47 || header[376] !== 0x47) {
          throw new Error("This HLS stream contains a segment that is not MPEG-TS.");
        }
        await file.stream().pipeTo(writer, { preventClose: true });
        await workspace.input.removeEntry(file.name);
      }
      await reportProgress(index + batch.length, segments.length);
    }
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  } finally {
    controller.abort();
  }
  const file = await workspace.output.getFile();
  return file.slice(0, file.size, "video/mp2t");
}
