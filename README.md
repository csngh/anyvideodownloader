<div align="center">

<img src="icons/icon-128.png" alt="Any Video Downloader icon" width="112">

# Any Video Downloader

### Save the video or audio playing in your browser tab, as one clean file

Detects direct media files and HLS streams as they load, then saves them with one click.<br>
Everything runs inside the browser: no server, no account, no companion app, no telemetry.

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)
![Chromium 116+](https://img.shields.io/badge/Chromium-116%2B-5484F8?logo=googlechrome&logoColor=white)
![Tested in Brave](https://img.shields.io/badge/Tested%20in-Brave-FB542B?logo=brave&logoColor=white)
![No tracking](https://img.shields.io/badge/Telemetry-none-2EA44F)

<img src="docs/popup-detected.png" alt="The popup listing three detected videos with thumbnails, durations and a blue download button on each" width="400">

</div>

## Highlights

- **Open the popup, press download.** Videos and audio playing in the tab appear with a thumbnail, duration and size. The blue button saves with your defaults.
- **Streams become one file.** HLS playlists are fetched segment by segment and packaged as **MP4** or **MPEG-TS**. Pick a quality, and a separate audio track is included when the stream declares one. There is no size, segment-count or time limit set by the extension.
- **One card per video.** Links that only differ in refreshed access tokens are merged, mirrors of the same player collapse into a single entry, and two different videos that happen to share a filename stay separate.
- **Quiet by default.** Interface sounds and other background audio are left out of the list. Standalone audio still appears when you open it directly or play it in a visible audio player.
- **Works with streams that check where requests come from.** Requests for playlists and segments carry the tab's own `Origin` and `Referer`, as the page's player does, and expired segment links are renewed when the server offers a replacement.
- **A tidy Downloads tab.** It lists only the files this extension saved, shows live progress, and offers **Clear downloads**. Clearing never deletes a file, and the list empties itself every time the browser restarts.
- **Row menu for the details.** Choose another quality or format, rename the file, or dismiss an item from the three-dot menu.
- **Private windows.** Turn on **Allow in Private**. Private tabs keep their detected media and jobs apart from regular windows.
- **Blocked sites.** The author can ban any domain from ever being detected or saved by listing it in one file ([see below](#blocked-sites)).

<div align="center">

<img src="docs/popup-progress.png" alt="An HLS download in progress with a segment progress bar" width="300">&nbsp;&nbsp;<img src="docs/popup-downloads.png" alt="The Downloads tab with two completed files and a Clear downloads button" width="300">

</div>

## Install

Any Video Downloader has no build step.

1. Open `brave://extensions` (or `chrome://extensions`).
2. Turn on **Developer mode**, click **Load unpacked**, and select this `anyvideodownloader` folder.
3. Open or reload a page and start playback. Click the toolbar icon (or find it in the Extensions menu) and press the blue button.
4. Optional: in the extension's **Details**, turn on **Allow in Private** to use it in private windows.

## Using it

| You want to | Do this |
| --- | --- |
| Save with your defaults | Press the blue download button on a row |
| Choose quality or format | Row menu **⋯ → Options**, then **Save** |
| Rename before saving | Row menu **⋯ → Rename** |
| Hide an item | Row menu **⋯ → Dismiss** (it stays hidden until you reload the page) |
| Watch progress | **Downloads** tab, or the bar at the bottom of the popup |
| Empty the list | **Downloads → Clear downloads** |
| Change defaults | The gear icon opens the settings page |

<div align="center">

<img src="docs/settings.png" alt="The settings page with default quality, default format and an option to expand renditions" width="460">

</div>

## What it can save

| Media | Support |
| --- | --- |
| **Direct video and audio** (`.mp4`, `.webm`, `.mp3` and similar) | Saved by the browser, with progress in its Downloads list |
| **HLS**, on demand and unencrypted | MPEG-TS or fragmented MP4 playlists, saved as MPEG-TS or MP4, with separate audio tracks included |
| **DASH** | Detected and labelled, but saving is not supported |
| **Live or encrypted HLS**, and site-specific player integrations | Not supported in this version |

The popup puts the main HLS playlist first and groups its renditions and other playlists below it. It shows a frame or poster from the page where it can, and can decode the start of a stream to preview it. Direct downloads use the detected filename, and HLS downloads use a matching player or page title.

## How it works

- **Detection.** The extension watches media responses in the tab. It also reads the start of playlists the player already received, so it can tell a main playlist from its renditions and from initialization fragments, and it checks loaded video and audio elements for sources the network pass missed.
- **Fresh playlists.** Playlists are requested again when a download starts. If a segment is refused with HTTP 403, the playlist is refreshed once, and the request is retried only when the server supplies a new URL for that same segment.
- **Assembly.** HLS segments stream into temporary browser storage and are then packaged, so large files don't have to fit in memory. Free disk space still matters.
- **Cleanup.** Detected URLs and metadata are dropped when the tab navigates or closes.

## Permissions

| Permission | Why it is needed |
| --- | --- |
| Access to `http://` and `https://` sites | To spot media responses, including those served from CDNs on other hosts |
| `webRequest` | To see media and playlist responses as the page loads them |
| `declarativeNetRequest` | To add the tab's `Origin` and `Referer` to the extension's own playlist and segment requests |
| `downloads` | To save files and list the ones this extension saved |
| `offscreen` | To assemble HLS streams in a hidden page |
| `scripting` | To look for media in loaded video and audio elements when the popup opens |
| `webNavigation` | To clear a tab's detected media when it navigates |
| `storage`, `unlimitedStorage` | To keep your settings and hold large temporary files while a stream is assembled |

The extension doesn't collect request headers, browsing history or any other data, and it sends nothing anywhere except the requests that fetch the media you chose to save.

## Blocked sites

`blocked-domains.js` lists domains where the extension will not detect or save media:

```js
export const blockedDomains = [
  "example.com",
];
```

Add one domain per line, in quotes. A domain also covers all of its subdomains. A block applies when either the page you are on or the media's own host matches. Reload the extension after editing the file.

## Known limitations

- Media has to load without a login: requests are sent without cookies, and redirects are not followed.
- Play a stream for a few seconds first, so the browser can see every host it uses.
- One HLS download can be assembled at a time.
- DASH, live streams, encrypted streams and DRM-protected video aren't supported.
- Some servers refuse requests from extensions however they are sent. In that case the extension reports that the server denied the request.

## Responsible use

Save only media you have permission to download. Respect each site's terms and the rights of the people who made the content.

## Project layout

| File | Role |
| --- | --- |
| `manifest.json` | Extension manifest (Manifest V3) |
| `background.js` | Detection, duplicate merging, download jobs, request-header rules |
| `media.js`, `previews.js` | Classifying media, filenames, thumbnails and titles |
| `hls.js`, `hls-mp4.js`, `hls-workspace.js`, `offscreen.js` | HLS parsing, segment fetching and MP4 or MPEG-TS assembly |
| `hls-sniffer.js`, `hls-bridge.js` | Recognising playlists the page's player already fetched |
| `popup.html`, `popup.js`, `popup.css`, `downloads-view.js` | The popup and its Downloads tab |
| `options.html`, `options.js`, `options.css`, `preferences.js` | The settings page |
| `blocked-domains.js` | Domains the extension refuses to handle |

## Credits

MP4 packaging uses [Mediabunny 1.66.5](https://www.npmjs.com/package/mediabunny/v/1.66.5) ([MPL 2.0](vendor/mediabunny-LICENSE.txt)), bundled locally. Its corresponding source is in the [original npm package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.5.tgz).
