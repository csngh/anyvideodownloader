export const isPrivate = chrome.extension.inIncognitoContext;

// chrome.storage.session is shared between Chromium's split contexts. The
// private profile's IndexedDB lives in memory and closes with that profile.
const channel = isPrivate ? new BroadcastChannel("anyvideodownloader-private-session") : null;
let database;

function openPrivateDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("anyvideodownloader-private-session", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("session");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    database = undefined;
    throw error;
  });
  return database;
}

async function privateTransaction(mode, mutate) {
  const db = await openPrivateDatabase();
  const transaction = db.transaction("session", mode);
  return new Promise((resolve, reject) => {
    transaction.onabort = () => reject(transaction.error || new Error("Private session storage closed."));
    let result;
    transaction.oncomplete = () => resolve(result);
    try {
      result = mutate(transaction.objectStore("session"));
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

const privateStorage = {
  get(keys) {
    return privateTransaction("readonly", (store) => {
      const entries = {};
      for (const key of [keys].flat()) {
        const request = store.get(key);
        request.onsuccess = () => {
          if (request.result !== undefined) entries[key] = request.result;
        };
      }
      return entries;
    });
  },
  async set(entries) {
    await privateTransaction("readwrite", (store) => {
      for (const [key, value] of Object.entries(entries)) store.put(value, key);
    });
    channel.postMessage(Object.fromEntries(
      Object.entries(entries).map(([key, newValue]) => [key, { newValue }])
    ));
  },
  async remove(keys) {
    const list = [keys].flat();
    await privateTransaction("readwrite", (store) => {
      for (const key of list) store.delete(key);
    });
    channel.postMessage(Object.fromEntries(list.map((key) => [key, {}])));
  }
};

export const session = isPrivate ? privateStorage : chrome.storage.session;

export function onSessionChanged(listener) {
  if (channel) channel.addEventListener("message", ({ data }) => listener(data));
  else chrome.storage.session.onChanged.addListener(listener);
}
