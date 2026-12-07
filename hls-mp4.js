import {
  BlobSource, CanvasSink, Conversion, CustomPathedSource, HLS_FORMATS,
  Input, MP4, MPEG_TS, Mp4OutputFormat, Output, StreamTarget
} from "./vendor/mediabunny.min.mjs";

export async function frameFromBlob(blob, signal) {
  const input = new Input({ source: new BlobSource(blob), formats: [MP4, MPEG_TS] });
  const stop = () => input.dispose();
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const video = await input.getPrimaryVideoTrack();
    if (!video || !await video.canDecode()) return "";
    const sink = new CanvasSink(video, { width: 160, height: 90, fit: "contain" });
    const first = await video.getFirstTimestamp();
    const frame = await sink.getCanvas(first + 0.25);
    if (!frame) return "";
    if (typeof frame.canvas.toDataURL === "function") return frame.canvas.toDataURL("image/jpeg", 0.73);
    const image = await frame.canvas.convertToBlob({ type: "image/jpeg", quality: 0.73 });
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(image);
    });
  } finally {
    signal.removeEventListener("abort", stop);
    input.dispose();
  }
}

export async function packageMp4(root, playlists, resources, expected, signal, fetchBlob, fileHandle) {
  const source = new CustomPathedSource(root.href, async ({ path }) => {
    const url = new URL(path, root).href;
    const playlist = playlists.get(url);
    if (playlist) return new BlobSource(new Blob([playlist]));
    if (!resources.has(url)) throw new Error("The HLS playlist references an unknown media resource.");
    return new BlobSource(await fetchBlob(url));
  });
  const writer = await fileHandle.createWritable();
  const input = new Input({ source, formats: HLS_FORMATS });
  const target = new StreamTarget(writer, { chunked: true });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });
  const stop = () => input.dispose();
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const [video, audio] = await Promise.all([input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack()]);
    if (expected.video && !video) throw new Error("The selected HLS quality did not contain a readable video track.");
    if (expected.audio && !audio) throw new Error("The separate HLS audio track could not be read.");
    const codecs = await Promise.all([video?.getCodec(), audio?.getCodec()]);
    const supported = output.format.getSupportedCodecs();
    if ((video && !supported.includes(codecs[0])) || (audio && !supported.includes(codecs[1]))) {
      throw new Error("A track uses a codec that cannot be copied to MP4.");
    }
    const conversion = await Conversion.init({ input, output, tracks: "primary", showWarnings: false });
    if (!conversion.isValid || [video, audio].some((track) => track && !conversion.utilizedTracks.includes(track))) {
      throw new Error("The HLS tracks could not be packaged together as MP4.");
    }
    await conversion.execute();
    const file = await fileHandle.getFile();
    await validateOutput(file, expected.duration);
    return file;
  } catch (error) {
    await output.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    if (signal.aborted) throw new Error("HLS processing stopped or timed out.");
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    input.dispose();
  }
}

async function validateOutput(file, expectedDuration) {
  const output = new Input({ source: new BlobSource(file), formats: [MP4] });
  try {
    const duration = await output.getDurationFromMetadata();
    const tolerance = Math.max(3, (expectedDuration || 0) * 0.03);
    if (!Number.isFinite(duration) || duration <= 0 ||
      (expectedDuration && Math.abs(duration - expectedDuration) > tolerance)) {
      throw new Error("The MP4 duration does not match the HLS playlist. No file was saved.");
    }
  } finally {
    output.dispose();
  }
}
