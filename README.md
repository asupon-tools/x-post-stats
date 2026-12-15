# X Post Stats in Timeline

[日本語](README.ja.md) | **English**

A Chrome / Edge extension that shows post analytics **directly in the X (Twitter) timeline** — no need to open each post's detail screen.

X recently moved the impression count off the timeline. This extension brings it back, and for **your own posts** it also shows engagements, profile visits and more.

## What it shows

Icon + number, aligned under X's own action icons (hover an icon to see its name). Numbers of 100,000 or more are shortened (e.g. `12.3K`, `1.2M`).

| Posts | Row 1 | Row 2 |
|---|---|---|
| **Your posts** | Impressions / Engagements / Bookmarks / Profile visits | Detail expands / Follows / Link clicks |
| **Other people's posts** | Impressions / Bookmarks | — |

The UI follows X's display language: Japanese when X is set to Japanese, English otherwise.


It looks something like this.

<img width="584" height="452" alt="image" src="https://github.com/user-attachments/assets/45c7038e-1a17-4a41-a860-895d5ae0823d" />

## Tested on
- Microsoft Edge (normal and InPrivate window)
- Google Chrome

Other browsers (Brave, Firefox, etc.) are untested. Chrome/Edge 111 or later is required.

## Install
1. Download this repository and unzip it.
2. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the `extension` folder.
5. Reload x.com.

## Using it in a private window (Incognito / InPrivate)
Extensions are disabled in private windows by default, and you cannot install them from inside one. Install in a normal window first, then:

- **Edge**: `edge://extensions` → the extension's **Details** → turn ON **Allow in InPrivate**
- **Chrome**: `chrome://extensions` → the extension's **Details** → turn ON **Allow in Incognito**

Then reload x.com in the private window. Note that you have to be logged in to X inside the private window, and saved data is discarded when the private window is closed.

## How it works
1. Impressions and bookmark counts are read from the API responses X already sends to the page.
2. For your own posts, the extension calls the same internal `TweetActivityQuery` API that X's analytics screen uses (the time range is derived from the post ID), reusing the page's own auth headers, and reads `datapoints_grid`.
3. Requests are throttled: 2–3.5 s apart, at most 100 per hour, paused for 15 minutes on any error, your own posts only, and each post is refreshed at most once an hour.

## Settings
At the top of `extension/content.js` there is a `CFG` object. Set `autoFetch: false` to disable the automatic requests (only values from analytics screens you open yourself are saved).

## Privacy & security
- **Nothing is sent to any external server.** The only requests are to X's own API on x.com.
- No extra permissions are requested; it only runs on x.com / twitter.com.
- Per-post numbers and your handle are stored in the page's `localStorage`. X's auth headers are kept in memory only and are never stored.
- No `eval`, no `innerHTML`; everything is rendered with `textContent` and DOM APIs.

## Disclaimer
- Unofficial; not affiliated with or endorsed by X Corp.
- The automatic fetching calls X's internal API from outside X's own UI. This may violate X's Terms of Service, may hit rate limits, and could lead to restrictions on your account. **Use at your own risk**, and consider `autoFetch: false` if you are concerned.
- X can change its internal API at any time, which may break this extension without notice.

## Troubleshooting
Run these in the browser console on x.com:

- `__xps.status()` — whether auth headers were learned, the last request status (e.g. `HTTP 403`)
- `__xps.dump()` — saved data
- `__xps.show("TweetActivityQuery")` — the latest analytics request and response

If values stay as `—`, scroll a little so X makes some API calls, then check `__xps.status()` and open an issue with its output.

## Credits & license
Licensed under the MIT License — see [LICENSE](LICENSE).
