const key = "preferences";

export async function loadPreferences() {
  const { [key]: saved } = await chrome.storage.local.get(key);
  return {
    quality: saved?.quality === "lowest" ? "lowest" : "highest",
    format: saved?.format === "ts" ? "ts" : "mp4",
    renditions: Boolean(saved?.renditions)
  };
}

export function savePreferences(preferences) {
  return chrome.storage.local.set({ [key]: preferences });
}
