export { applyTextChange, applyTextChanges, countLines, createFullReplacementChange, getEndPosition } from './applyChanges';
export { buildDiffFrames, formatFrameUnifiedDiff, getFramePreviousContent } from './diffEngine';
export { escapeHtml, highlightLinesHtml } from './highlight';
export { mapLanguageIdToHljs } from './languageMap';
export { RecordingReplayer, replayToEnd, verifyRecordingReplay } from './replayer';
export * from './types';
