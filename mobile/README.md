# Lumina Photos Mobile App (Expo + React Native)

A fast, Google Photos-inspired mobile client for self-hosted **Lumina Photos (`lumina-media`)**, built with **Expo SDK 58**, **React Native**, and **TypeScript** — **with zero AI features**.

## Architecture & Performance Optimizations

- **60fps Virtualized Timeline (`@shopify/flash-list` + `expo-image`)**:
  - Date-grouped photo/video grid with recycled cells, `drawDistance={800}`, and `memory-disk` native image caching.
  - Adaptive thumbnail sizing (`?size=sm` 180px for 4–5 column overview grids, `?size=md` 400px for 2–3 column grids, `?size=lg` 1200px progressive viewer previews) paired with `ETag` / `304 Not Modified` caching.
  - Pinch-to-zoom column density switching (`2×`, `3×`, `4×`, `5×`) + quick density toggle.
  - Drag-to-scrub right-edge timeline scrollbar with month/year floating pill and haptic ticks.
- **Cold-Start Cache + Delta Sync**:
  - Hydrates instantly from cached timeline & album metadata in `AsyncStorage` while authenticating with `expo-secure-store` tokens.
  - Runs incremental delta sync via `GET /api/media/sync?updated_after=...` (receiving only modified items and `deleted_ids`) instead of re-downloading the full library.
- **Gesture-Driven Fullscreen Viewer (`react-native-reanimated` + `react-native-gesture-handler`)**:
  - Horizontal swipe pager across the current collection.
  - Focal-point pinch-to-zoom (`1×–5×`), double-tap zoom (`1× ↔ 2.5×`), pan while zoomed, and pull-down-to-dismiss with animated backdrop fade.
  - Native video playback via `expo-video` with authenticated `HTTP 206` byte-range streaming.
  - Swipe/tap EXIF inspector (camera, lens, ISO, aperture, shutter speed, focal length, GPS, SHA-256), editable captions, OS share sheet, save-to-device, favorite, album assignment, and trash/restore.
- **Camera Roll Auto-Backup (SHA-256 Deduplicated)**:
  - Camera Roll is selected by default; other device folders can be included individually from the On-Device Gallery folder picker.
  - A global switch starts or stops all backup jobs; enabled backups page through the full selected folders, using foreground + periodic background tasks (`expo-background-task` + `expo-task-manager`).
  - Wi-Fi-only and include-videos options are available. SHA-256 checks skip files already on the server before upload.
- **Photos Tab**:
  - Shows all local Camera Roll photos and videos with per-item backup status; the existing server library remains available from the Photos tab.
- **On-Device Gallery**:
  - Browse local photos and videos without a server connection, with device-folder selection and a full-screen viewer.
  - Per-item cloud badges show whether each local asset is recorded as backed up; each folder has an independent backup switch.
- **Library, Albums & Fast Non-AI Metadata Search**:
  - Material Design 3 light & dark themes (System / Light / Dark).
  - Library utilities (**Favorites**, **Videos**, **Trash**) and Albums (create, rename, delete, add/remove items).
  - Instant search across filenames, captions, EXIF camera models, and `YYYY-MM` dates.

## Running Locally

```bash
cd mobile
npm install
npm run typecheck
npx expo start
```

- Scan the QR code with **Expo Go** on Android/iOS, or build a native development client with `npx expo run:android` / `npx expo run:ios` (recommended for background task testing and full `expo-media-library` access).
- When connecting to a self-hosted server on your LAN (e.g. `http://192.168.1.50:8181`), ensure your phone and server are on the same network/VPN and `server.host` in `config.yaml` is bound to `0.0.0.0` (or your LAN IP).

## GitHub Actions Android Builds

`.github/workflows/android-apk.yml` builds Android APKs on GitHub-hosted runners with `eas build --local`; it does not use EAS Workflows. Add an `EXPO_TOKEN` repository Actions secret with access to this EAS project and its Android signing credentials. Pull requests use the preview profile, pushes to configured branches use production, and manual runs can select any profile. The APK is uploaded as a workflow artifact.
