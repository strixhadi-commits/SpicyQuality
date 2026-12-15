# Spicetify Playback Quality Pill

A standalone, single-file Spicetify extension (`playback-quality.js`, plain DOM, no React, no external dependencies) that displays a semi-transparent acrylic pill in Spotify's top navigation bar (between Marketplace and Home) showing the current playback quality.

## Display Rules

| Playback State | Pill Text | Style | Opacity |
|---|---|---|---|
| Lossless, 24-bit | `Lossless 24-bit` | Frosted acrylic (`rgba(255,255,255,0.12)`, `blur(18px)`) | `1` |
| Lossless, 16-bit | `Lossless 16-bit` | Frosted acrylic (`rgba(255,255,255,0.12)`, `blur(18px)`) | `1` |
| Lossless, depth being checked | `Lossless (checking...)` | Frosted acrylic (`rgba(255,255,255,0.12)`, `blur(18px)`) | `1` |
| Lossless, depth unreadable | `Lossless` | Frosted acrylic (`rgba(255,255,255,0.12)`, `blur(18px)`) | `1` |
| Non-lossless (`VERY_HIGH`, `HIGH`, `NORMAL`, `LOW`) | `Very High (~320 kbps)`, `High (~160 kbps)`, `Normal (~96 kbps)`, `Low (~24 kbps)` | Frosted acrylic (`rgba(255,255,255,0.08)`, `blur(18px)`) | `0.9` |
| Unknown level | `Quality unknown` | Frosted acrylic (`rgba(255,255,255,0.05)`, `blur(18px)`) | `0.5` |

Clicking the pill logs a redacted quality report to the console, clears the cached depth for the current track, shows a Spicetify notification, and re-checks.

## Why `SpicyQuality` Broke & How This Fixes It

1. **Direct 16-bit vs 24-bit detection from Spotify state:** `SpicyQuality` ignored the distinction between `bitrateLevel = 5` (`HIFI` = 16-bit) and `bitrateLevel = 6` (`HIFI24` = 24-bit) already reported by Spotify's `playbackQuality`. This extension maps `HIFI` -> `16-bit` and `HIFI24` -> `24-bit` directly.
2. **No fragile UI clicking:** `SpicyQuality` tried to click the Connect device button using guessed, English-only DOM selectors (`button[data-testid="device-picker-icon-button"]`, `[data-testid="device-picker"]`, `"This computer"`), which fail on modern Spotify desktop (where Connect opens in the right sidebar and labels are localized), causing visible sidebar flashes and self-disabling after two misses. This extension never clicks Spotify's UI; when `hifiStatus` is `ON` without a `bitrateLevel`, it briefly polls player state (every `100 ms`, up to `900 ms` total) and passively reads any already-open Connect panel before settling on `Lossless`.
3. **Better state & event coverage:** Reads `Spicetify.Player.data`, `Spicetify.Platform.PlayerAPI.getState()`, and `Spicetify.Platform.PlayerAPI._state` (each wrapped in `try/catch`), subscribes to `PlayerAPI.getEvents()` `"update"` events when available, and schedules sub-1-second post-`songchange` follow-up reads (`150 ms`, `450 ms`, `900 ms`) to catch delayed quality updates.

## Install

Copy `playback-quality.js` into your Spicetify `Extensions` folder, then run:

```bash
spicetify config extensions playback-quality.js
spicetify apply
```

- **Windows:** `%APPDATA%\spicetify\Extensions\playback-quality.js`
- **macOS / Linux:** `~/.config/spicetify/Extensions/playback-quality.js`

To remove everything cleanly from DevTools without restarting Spotify:

```js
globalThis.audioQualityCleanup()
```

## Verification Status

- **Browser / DOM tests (`test.html` in headless Microsoft Edge / Chromium):** **13 passed, 0 failed** — covering all quality tiers, frosted acrylic styling, opacity, state-source fallbacks, rapid track skipping, 100-entry LRU cache eviction, passive DOM depth parsing, pill-click redaction & re-check, reload/cleanup, top-bar placement between Marketplace and Home (plus top-right fallback), real `MutationObserver` remounting, async `PlayerAPI` `"update"` / `songchange` follow-ups, hostile redaction inputs, and isolated iframe auto-bootstrap.
- **Static check (Python 3.12):** Passed (`0` forbidden APIs, delimiters balanced).
- **Live Spotify desktop:** Not run in this environment; use the DevTools checklist below to verify against your live Spotify client.

### Browser Test Suite (`test.html`)
Open `test.html` directly in Chrome or Edge to run the zero-dependency mocked Spicetify/DOM test suite.

### Live Spotify DevTools Checklist
1. Play a Very High (320 kbps) track and a Lossless track (16-bit and 24-bit) — verify the pill text, frosted acrylic transparency, and placement between Marketplace and Home in the top navigation bar.
2. Click the pill — verify the console shows a redacted `[AudioQuality] playback quality:` object (no tokens, emails, full URIs, or device names), a notification appears, and the pill briefly shows `Lossless (checking...)` before settling.
3. Reload the extension or run `globalThis.audioQualityCleanup()` — verify no duplicate pills remain.
