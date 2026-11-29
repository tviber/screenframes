# Changelog

## 0.0.2

### Added

- `meta.json` sidecar summaries so the recordings sidebar can load without parsing full event streams. Missing or corrupt metadata falls back to `recording.json`.
- Shared `dist/core.mjs` entry point exposing `highlightLinesHtml`, `getFramePreviousContent`, and `formatFrameUnifiedDiff` for downstream renderers.
- Windows microphone auto-detection: `audioDevice: "default"` now resolves to the first DirectShow input device.
- Warning notification when FFmpeg audio capture exits unexpectedly; code recording continues.

### Changed

- Slimmed `frames.json` by removing redundant `previousContent` and `unifiedDiff` fields; both are derived on demand.
- Removed JSON Schema files; `src/core/types.ts` is now the single source of truth for recorded data.
- Split recording internals into `DocumentTracker` and `EventThrottler`, with a realistic walkthrough replay fixture covering the new pipeline.
- Removed unused settings (`audioSampleRate`, `audioChannels`, `recordSelections`, `recordViewport`, `autoExportDiffFrames`). Audio is recorded at 48 kHz mono.
- Improved changed-line classification so multi-line replacements are reported as modified rather than added.
- Dropped the legacy `onStartupFinished` activation event.

## 0.0.1

- Initial ScreenFrames VS Code extension release.
