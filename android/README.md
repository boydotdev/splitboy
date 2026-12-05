# Splitboy for Android

Splitboy’s Android app is a secure native shell around the same browser-local separation engine
used by `app.splitboy.com`. That is deliberate: Splitboy’s model, Web Audio decoding, resumable
jobs, stems, and history all live on-device in WASM + IndexedDB. Reimplementing only the chrome in
Compose would split the product into two incompatible engines. The app adds the Android pieces the
web app cannot provide: file-picker integration, reliable large WAV/ZIP export to Downloads,
endpoint settings, loading/offline/error recovery, native launcher treatment, and two widgets.

## Architecture and behavior

- **WebView workspace** — JavaScript, DOM storage, IndexedDB, WebAssembly, and audio playback are
  enabled. File-scheme access, mixed content, automatic popups, and non-user-initiated media are
  disabled. Links outside the configured Splitboy origin open in the user’s browser.
- **Private endpoint configuration** — the default is the public
  `https://app.splitboy.com`. A different HTTPS origin can be entered from the native settings
  button and is stored only in private app preferences. Cleartext is rejected except for
  `localhost`/`127.0.0.1` development. URLs containing credentials, query strings, or fragments
  are rejected; no token or tailnet hostname is compiled into the package.
- **Downloads** — the web workspace streams browser-local Blobs through a narrow JavaScript bridge
  in 256 KiB chunks. Android writes them to `Downloads/Splitboy`. The bridge requires a recent user
  touch, sanitizes names, caps size at 2 GiB, and exposes no read access or credential APIs.
- **Loading/offline/error/refresh** — a native first-load surface distinguishes offline and HTTP
  failures, offers retry, and leaves already-loaded local work usable if connectivity drops. The
  toolbar refreshes the workspace and opens endpoint settings. The web UI owns its established
  empty, queue, resume, separation-progress, playback, and processing-error states.
- **Background separation** — starting a split promotes the app process to an Android foreground
  media-processing service with an ongoing progress notification and partial CPU wake lock. The
  WebView renderer keeps important priority, and the activity deliberately leaves it running when
  another app covers Splitboy or the screen turns off. Tapping Back during a split backgrounds the
  activity instead of destroying the job; returning through the notification restores the live UI.
  Android 15+ uses the platform media-processing promotion directly, and later progress updates
  replace the existing notification without attempting a prohibited background service restart.
  The web client also keeps Chromium's audio scheduler active with an inaudible non-zero signal;
  a literally silent Web Audio graph is moved to a fake sink after 30 seconds.
- **State bridge** — when the app is open, Splitboy sends only recent track metadata and process
  state (never audio or credentials) to private preferences for widgets. Audio and complete history
  remain in the configured origin’s WebView storage.

## Widgets

1. **Quick Split** shows whether the local model is ready, offline, or processing, plus the cached
   saved count. Its two native actions open Splitboy at the source pane with either **2 stems**
   (vocals + instrumental) or **4 stems** preselected.
2. **Recent Splits** mirrors Splitboy’s dark/lime result rows and shows the three latest locally
   saved songs with duration and stem count. It has explicit first-run and offline-cache states.

Widgets render the last app snapshot. Active jobs now continue under a visible Android foreground
service; a force-stop, device restart, or swiping Splitboy away still interrupts the WebView, and
the existing checkpoint banner resumes the last incomplete job on the next open. App state updates
both widgets immediately.

## Build

Requirements: JDK 17 and Android SDK platform/build-tools 36.

```bash
export JAVA_HOME=/path/to/jdk-17
export ANDROID_HOME=/path/to/android-sdk
./gradlew assembleDebug
```

For local web development, reverse Vite’s port and compile a loopback endpoint:

```bash
adb reverse tcp:5173 tcp:5173
./gradlew assembleDebug -PsplitboyBaseUrl=http://127.0.0.1:5173
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Debug builds append `.debug`, so they can coexist with the release app.

## Signed release and installation

Keep the release key outside Git and reuse it for every upgrade. Create it once, copy
`keystore.properties.example` to `$HOME/.config/splitboy-android/keystore.properties`, and run:

```bash
./scripts/build-release.sh
```

The signed result is `app/build/outputs/apk/release/app-release.apk`. Generated APKs, SDK paths,
signing material, and private configuration are ignored. The reviewed package is published at:

`https://app.splitboy.com/downloads/Splitboy.apk`

On a Pixel, open that URL, approve the browser’s one-time **Install unknown apps** prompt, and
install. Open Splitboy once so the app can initialize its private local workspace, then long-press
the home screen and choose **Widgets → Splitboy → Quick Split / Recent Splits**. A later APK signed
with the same key and a higher `versionCode` upgrades in place and preserves endpoint settings,
WebView history, cached stems, and widget instances.
