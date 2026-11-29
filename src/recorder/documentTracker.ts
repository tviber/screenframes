import * as vscode from 'vscode';
import {
  applyTextChanges,
  countLines,
  createFullReplacementChange
} from '../core/applyChanges';
import { mapLanguageIdToHljs } from '../core/languageMap';
import type { RecordedFile, RecordingSelection, TextChange } from '../core/types';
import { shouldTrackDocument, toRecordedPath } from './documentFilter';
import { sha256Hex } from './hash';

export class DocumentTracker {
  private readonly uriToFileId = new Map<string, string>();
  private readonly files = new Map<string, RecordedFile>();
  private readonly trackedFileIds = new Set<string>();
  private readonly preChangeSnapshots = new Map<string, string>();
  private readonly shadowContents = new Map<string, string>();

  get fileCount(): number {
    return this.files.size;
  }

  getFileId(uriString: string): string | undefined {
    return this.uriToFileId.get(uriString);
  }

  isEligible(doc: vscode.TextDocument, outputDir: string): boolean {
    return shouldTrackDocument({
      scheme: doc.uri.scheme,
      fsPath: doc.uri.fsPath,
      uriString: doc.uri.toString(),
      outputDirFsPath: outputDir,
      recordingScope: 'visited'
    });
  }

  isTrackable(
    doc: vscode.TextDocument,
    outputDir: string,
    recordingScope: 'visited' | 'activeFileOnly',
    selection?: RecordingSelection
  ): boolean {
    const uriString = doc.uri.toString();
    const existingId = this.uriToFileId.get(uriString);
    return shouldTrackDocument({
      scheme: doc.uri.scheme,
      fsPath: doc.uri.fsPath,
      uriString,
      outputDirFsPath: outputDir,
      recordingScope,
      selection,
      trackedFileIds: this.trackedFileIds,
      fileId: existingId ?? uriString
    });
  }

  cacheSnapshotIfEligible(doc: vscode.TextDocument, outputDir: string): void {
    const uriString = doc.uri.toString();
    if (!this.uriToFileId.has(uriString) && this.isEligible(doc, outputDir)) {
      this.preChangeSnapshots.set(uriString, doc.getText());
    }
  }

  /** Reconcile paused edits at the resume boundary without recording intermediate keystrokes. */
  reconcile(doc: vscode.TextDocument): { fileId: string; changes: TextChange[] } | undefined {
    const uri = doc.uri.toString();
    const fileId = this.uriToFileId.get(uri);
    if (!fileId) {
      this.preChangeSnapshots.set(uri, doc.getText());
      return undefined;
    }
    if (this.shadowContents.get(fileId) === doc.getText()) return undefined;
    return { fileId, changes: this.applyChange(fileId, [], doc.getText()) };
  }

  enroll(
    doc: vscode.TextDocument,
    capturedAtMs: number,
    workspaceRoot?: string
  ): { fileId: string; isNew: boolean } {
    const uriString = doc.uri.toString();
    const existing = this.uriToFileId.get(uriString);
    if (existing) {
      return { fileId: existing, isNew: false };
    }

    const fileId = `file-${this.files.size + 1}`;
    const recordedPath = toRecordedPath(uriString, doc.uri.fsPath, workspaceRoot);
    const initialContent = this.preChangeSnapshots.get(uriString) ?? doc.getText();
    const eol: '\n' | '\r\n' = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';

    const recordedFile: RecordedFile = {
      fileId,
      path: recordedPath,
      uri: uriString,
      languageId: doc.languageId,
      hljsLanguage: mapLanguageIdToHljs(doc.languageId, recordedPath),
      eol,
      capturedAtMs,
      initialContent,
      initialSha256: sha256Hex(initialContent),
      initialLineCount: countLines(initialContent)
    };

    this.uriToFileId.set(uriString, fileId);
    this.trackedFileIds.add(fileId);
    this.files.set(fileId, recordedFile);
    this.shadowContents.set(fileId, initialContent);

    return { fileId, isNew: true };
  }

  applyChange(
    fileId: string,
    contentChanges: readonly vscode.TextDocumentContentChangeEvent[],
    actualText: string
  ): TextChange[] {
    const prevShadow = this.shadowContents.get(fileId) ?? '';
    let changes: TextChange[] = contentChanges.map((c) => ({
      range: {
        start: { line: c.range.start.line, character: c.range.start.character },
        end: { line: c.range.end.line, character: c.range.end.character }
      },
      rangeOffset: c.rangeOffset,
      rangeLength: c.rangeLength,
      text: c.text
    }));

    // Verify incremental replay against the live document; fall back to full replacement on drift.
    let replayedOk = false;
    try {
      replayedOk = applyTextChanges(prevShadow, changes) === actualText;
    } catch {
      replayedOk = false;
    }

    if (!replayedOk) {
      changes = [createFullReplacementChange(prevShadow, actualText)];
    }

    this.shadowContents.set(fileId, actualText);
    return changes;
  }

  finalizeFiles(): {
    filesRecord: Record<string, RecordedFile>;
    expectedFinals: Record<string, string>;
  } {
    const filesRecord: Record<string, RecordedFile> = {};
    const expectedFinals: Record<string, string> = {};

    for (const [fileId, file] of this.files.entries()) {
      const finalContent = this.shadowContents.get(fileId) ?? file.initialContent;
      expectedFinals[fileId] = finalContent;
      filesRecord[fileId] = {
        ...file,
        finalSha256: sha256Hex(finalContent),
        finalLineCount: countLines(finalContent)
      };
    }

    return { filesRecord, expectedFinals };
  }

  reset(): void {
    this.uriToFileId.clear();
    this.files.clear();
    this.trackedFileIds.clear();
    this.preChangeSnapshots.clear();
    this.shadowContents.clear();
  }
}
