import { loadPreferences, savePreferences } from "./preferences.js";

const quality = document.querySelector("#quality");
const format = document.querySelector("#format");
const renditions = document.querySelector("#renditions");
const saved = document.querySelector("#saved");
let hideTimer;

const preferences = await loadPreferences();
quality.value = preferences.quality;
format.value = preferences.format;
renditions.checked = preferences.renditions;

for (const input of [quality, format, renditions]) {
  input.addEventListener("change", async () => {
    try {
      await savePreferences({ quality: quality.value, format: format.value, renditions: renditions.checked });
      saved.textContent = "Saved";
      saved.removeAttribute("data-error");
    } catch (error) {
      saved.textContent = error.message;
      saved.setAttribute("data-error", "");
    }
    saved.hidden = false;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { saved.hidden = true; }, 2200);
  });
}
