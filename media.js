import { blockedDomains } from "./blocked-domains.js";

const extensions = new Map(Object.entries({
  mp4: "Video", webm: "Video", mov: "Video", mkv: "Video", m4v: "Video",
  ogv: "Video", avi: "Video", mpg: "Video", mpeg: "Video",
  mp3: "Audio", m4a: "Audio", aac: "Audio", ogg: "Audio", oga: "Audio",
  opus: "Audio", wav: "Audio", flac: "Audio"
}));

const mimeExtensions = {
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  "video/x-matroska": "mkv", "video/ogg": "ogv", "video/x-msvideo": "avi",
  "video/mpeg": "mpg", "audio/mp4": "m4a", "audio/mpeg": "mp3",
  "audio/aac": "aac", "audio/ogg": "ogg", "audio/wav": "wav",
  "audio/x-wav": "wav", "audio/flac": "flac", "audio/webm": "webm"
};

const accessParameters = new Set([
  "token", "sig", "signature", "expires", "policy", "key-pair-id", "hdnts", "hdnea",
  "x-amz-algorithm", "x-amz-credential", "x-amz-date", "x-amz-expires", "x-amz-security-token",
  "x-amz-signedheaders", "x-amz-signature", "x-goog-algorithm", "x-goog-credential",
  "x-goog-date", "x-goog-expires", "x-goog-signedheaders", "x-goog-signature"
]);

export function mediaAddress(input, ignoreAccess = false) {
  const url = new URL(input);
  url.hash = "";
  if (ignoreAccess) {
    for (const name of [...url.searchParams.keys()]) {
      if (accessParameters.has(name.toLowerCase())) url.searchParams.delete(name);
    }
    url.searchParams.sort();
  }
  return url.href;
}

export function mediaResourceKey(media) {
  const url = new URL(media.url);
  const extension = url.pathname.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  const ignoreAccess = (media.kind === "Video" || media.kind === "Audio") && extensions.has(extension);
  return `${media.kind}:${mediaAddress(url, ignoreAccess)}`;
}

function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function detectMedia(request, isHlsPlaylist = false) {
  if (request.statusCode < 200 || request.statusCode >= 300) return;
  const url = new URL(request.url);
  const headers = new Map(request.responseHeaders?.map(({ name, value }) =>
    [name.toLowerCase(), value]
  ));
  const mime = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() || "";
  const pathName = decode(url.pathname.split("/").pop());
  const disposition = headers.get("content-disposition") || "";
  const encoded = disposition.match(/(?:^|;)\s*filename\*=utf-8'[^']*'([^;]+)/i);
  const plain = disposition.match(/(?:^|;)\s*filename=(?:"([^"]+)"|([^;]+))/i);
  const name = encoded ? decode(encoded[1].trim()) : (plain?.[1] || plain?.[2]?.trim() || pathName);
  const pathExtension = pathName.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  const nameExtension = name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (!isHlsPlaylist && (mime === "video/mp2t" || ["m4s", "cmfv", "cmfa", "ts", "m2ts"].includes(pathExtension))) return;

  let kind;
  let extension;
  if (isHlsPlaylist || mime.endsWith("mpegurl") || pathExtension === "m3u8" || nameExtension === "m3u8") {
    kind = "HLS";
    extension = "ts";
  } else if (mime === "application/dash+xml" || pathExtension === "mpd") {
    kind = "DASH";
  } else if (mime.startsWith("video/") || mime.startsWith("audio/") ||
    (["", "application/octet-stream"].includes(mime) && extensions.has(nameExtension))) {
    kind = mime.startsWith("audio/") ? "Audio" : mime.startsWith("video/") ? "Video" : extensions.get(nameExtension);
    extension = extensions.has(nameExtension) ? nameExtension : mimeExtensions[mime];
  } else {
    return;
  }

  const filename = safeFilename(name, extension, kind);
  const length = request.statusCode === 206
    ? headers.get("content-range")?.match(/\/(\d+)$/)?.[1]
    : headers.get("content-length");
  return {
    url: url.href,
    host: url.hostname,
    frameId: request.frameId,
    kind,
    filename,
    bytes: kind === "Video" || kind === "Audio" ? Number(length) || null : null
  };
}

export function hlsFilename(originalName, title, format) {
  const original = originalName.replace(/\.ts$/i, "");
  const label = typeof title === "string" ? title.trim().replace(/\.(?:m3u8|mp4|ts)$/i, "") : "";
  return safeFilename(label || original, format, "HLS");
}

export function downloadFilename(item, { title, name, format = "mp4" } = {}) {
  const override = typeof name === "string" ? name.trim() : "";
  if (item.kind === "HLS") return hlsFilename(item.filename, override || title, format);
  if (!override) return item.filename;
  const extension = item.filename.match(/\.([a-z0-9]{1,10})$/i)?.[1];
  return safeFilename(override, extension, item.kind);
}

function safeFilename(name, extension, kind) {
  let clean = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_").trim();
  if (kind === "HLS") clean = clean.replace(/\.m3u8$/i, "");
  if (extension) clean = clean.replace(new RegExp(`\\.${extension}$`, "i"), "");
  clean = clean.replace(/^[. ]+|[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean)) clean = `_${clean}`;
  const encoder = new TextEncoder();
  let bytes = 0;
  let bounded = "";
  for (const character of clean) {
    bytes += encoder.encode(character).length;
    if (bytes > 220) break;
    bounded += character;
  }
  clean = bounded.replace(/[. ]+$/g, "") || kind.toLowerCase();
  return extension ? `${clean}.${extension}` : clean;
}

export function isBlocked(address) {
  let host;
  try { host = new URL(address).hostname.toLowerCase().replace(/\.$/, ""); } catch { return false; }
  return blockedDomains.some((entry) => {
    const domain = String(entry).trim().toLowerCase().replace(/^\.+|\.+$/g, "");
    return domain && (host === domain || host.endsWith(`.${domain}`));
  });
}
