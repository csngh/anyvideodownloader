let staging;

async function openStaging() {
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle("hls-staging", { create: true });
  // Only one offscreen document runs in a profile. Its previous files have no
  // live Blob URLs and can be removed after a browser or extension restart.
  for await (const name of directory.keys()) {
    if (/^[\da-f-]{36}$/i.test(name)) await directory.removeEntry(name, { recursive: true });
  }
  return directory;
}

export async function createWorkspace(jobId, format) {
  staging ??= openStaging().catch((error) => {
    staging = undefined;
    throw error;
  });
  const directory = await staging;
  const job = await directory.getDirectoryHandle(jobId, { create: true });
  const remove = () => directory.removeEntry(jobId, { recursive: true });
  try {
    return {
      input: await job.getDirectoryHandle("segments", { create: true }),
      output: await job.getFileHandle(`video.${format}`, { create: true }),
      clearInput: () => job.removeEntry("segments", { recursive: true }),
      remove
    };
  } catch (error) {
    await remove().catch(console.error);
    throw error;
  }
}
