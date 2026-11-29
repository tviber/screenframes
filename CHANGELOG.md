# Changelog

## 0.1.1

### Added

- Native recording scope picker for a workspace folder, one file, or multiple files, including multi-root workspaces and files outside a workspace.
- Pause/resume for code, editor events, microphone capture and the recording timer. Paused time is excluded from the saved timeline and audio.
- Cross-platform segmented microphone recording with aligned WAV, M4A, OGG and MP3 export. Audio segments remain available for retry if saving fails.
- Session, scope picker, path normalization, pause/replay and real-FFmpeg export regression tests.

### Changed

- Compact two-action view toolbar: scope/start while idle, pause/stop while recording, and resume/stop while paused. Secondary actions live in the overflow menu.
- Status bar shows a pause/resume timer and a separate stop button, using native theme colors.
- Selected files are snapshotted at startup; edits made while paused are reconciled at the resume boundary to preserve replay correctness.
- Recording JSON includes optional `recordingSelection` metadata; existing recordings remain compatible.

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
