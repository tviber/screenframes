import * as vscode from 'vscode';
import { listRecordings, type RecordingSummaryItem } from '../storage/recordingStore';

export function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatShortTimestamp(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${min}`;
}

export class RecordingTreeItem extends vscode.TreeItem {
  readonly summary: RecordingSummaryItem;

  constructor(summary: RecordingSummaryItem) {
    super(summary.title, vscode.TreeItemCollapsibleState.None);
    this.summary = summary;
    this.contextValue = 'recording';
    this.id = summary.recordingDir;

    const audioTag = summary.hasAudio
      ? (summary.audioFormat ?? 'audio').toUpperCase()
      : 'No Audio';
    const fileLabel = `${summary.fileCount} ${summary.fileCount === 1 ? 'file' : 'files'}`;
    const timeLabel = formatShortTimestamp(summary.createdAt);

    this.description = [formatDurationMs(summary.durationMs), fileLabel, audioTag, timeLabel]
      .filter(Boolean)
      .join(' · ');

    this.iconPath = new vscode.ThemeIcon(summary.hasAudio ? 'mic' : 'file-code');

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${summary.title}**\n\n`);
    md.appendMarkdown(`- Duration: \`${formatDurationMs(summary.durationMs)}\`\n`);
    md.appendMarkdown(`- Files: \`${summary.fileCount}\` | Events: \`${summary.eventCount}\` | Markers: \`${summary.markerCount}\`\n`);
    md.appendMarkdown(`- Audio: \`${audioTag}\`\n`);
    md.appendMarkdown(`- Replay Verified: \`${summary.verifiedReplay ? 'Yes' : 'No'}\`\n`);
    md.appendMarkdown(`- Path: \`${summary.recordingDir}\``);
    this.tooltip = md;

    this.command = {
      command: 'screenframes.openPreview',
      title: 'Preview Recording',
      arguments: [summary]
    };
  }
}

export class RecordingsTreeProvider implements vscode.TreeDataProvider<RecordingTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<
    RecordingTreeItem | undefined | void
  >();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private readonly getOutputDir: () => string;

  constructor(getOutputDir: () => string) {
    this.getOutputDir = getOutputDir;
  }

  refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  getTreeItem(element: RecordingTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: RecordingTreeItem): Promise<RecordingTreeItem[]> {
    if (element) {
      return [];
    }
    const items = await listRecordings(this.getOutputDir());
    return items.map((summary) => new RecordingTreeItem(summary));
  }
}
