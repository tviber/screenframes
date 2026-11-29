# ScreenFrames 数据格式规范（v1.0.0）

每次录制会在输出目录（默认为工作区下的 `.screenframes/`）创建一个独立子目录，例如：

```text
.screenframes/20261124-160512_app-ts/
├── recording.json   # 完整无损录制数据（初始源码、时间戳事件流、音轨元数据）
├── meta.json        # 轻量录制摘要（供列表视图快速加载）
├── frames.json      # 面向 highlight.js / 视频渲染的分组 Diff 关键帧
└── audio.wav        # 同步麦克风音轨（wav / m4a / ogg / mp3，无音频录制时不存在）
```

TypeScript 类型定义以 [src/core/types.ts](./src/core/types.ts) 为唯一事实来源。

---

## 1. `recording.json` 结构

`recording.json` 是完整、无损的录制母本，可精确重建任意毫秒时刻的文件内容、光标选区与滚动视口。

### 顶层字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `string` | 固定为 `"1.0.0"` |
| `id` | `string` | 录制目录名 / 唯一 ID |
| `title` | `string` | 录制标题（默认取录制开始时的活动文件名或工作区名称） |
| `createdAt` | `string` | ISO 8601 录制开始时间戳 |
| `durationMs` | `number` | 录制总时长（毫秒） |
| `workspaceName` | `string?` | 工作区名称 |
| `workspaceRoot` | `string?` | 工作区根目录路径 |
| `recordingScope` | `"visited" \| "activeFileOnly"` | 文件跟踪范围 |
| `recordingSelection` | `RecordingSelection?` | 0.1.1 新增的显式范围：`{ kind: "workspace", workspaceUri }` 或 `{ kind: "files", fileUris }`；旧版文件可缺省。存在时优先于 `recordingScope` |
| `editor` | `object` | `{ name, version, extensionVersion, platform }` |
| `audio` | `AudioTrackInfo?` | 麦克风音轨元数据（仅当开启录音时存在） |
| `initialActiveFileId` | `string \| null` | 录制开始时 (`t = 0`) 的活动文件 ID |
| `files` | `Record<string, RecordedFile>` | 录制过程中涉及的全部文件初始快照 |
| `markers` | `MarkerSummary[]` | 章节 / 关键点标记摘要 |
| `events` | `RecordingEvent[]` | 按时间顺序排列的带毫秒时间戳事件流 |
| `stats` | `RecordingStats` | 统计信息与回放校验标记 `verifiedReplay` |

### `AudioTrackInfo` 音轨对齐

```json
{
  "file": "audio.wav",
  "format": "wav",
  "codec": "pcm_s16le",
  "sampleRate": 48000,
  "channels": 1,
  "device": "default",
  "durationMs": 12450,
  "startOffsetMs": 32,
  "sizeBytes": 1195278
}
```

- **时间轴对齐公式**：代码事件时间轴 `t`（毫秒）对应的音频媒体时间 `audioTimeSec` 为：
  ```text
  audioTimeSec = Math.max(0, (t - audio.startOffsetMs) / 1000)
  ```
- 当 `startOffsetMs > 0` 时，表示 FFmpeg 音频流首帧比代码录制基准 `t = 0` 晚 `startOffsetMs` 毫秒启动。
- 0.1.1 的分段音频在保存时裁掉启动／停止过程、拼接有效录制片段，并以静音补齐延迟，因此新录制的 `startOffsetMs` 为 `0`。旧版偏移仍按上面的公式处理。
- 暂停时停止麦克风采集和事件记录，`durationMs` 与所有事件时间戳均不包含暂停时长。恢复时，已跟踪文件在暂停期间的修改以恢复点的 `doc.change` 同步；暂停时直接结束不包含这些修改。音频临时片段仅在整个会话保存成功后清理，保存失败可点击 Stop 重试。

### `RecordedFile` 初始源码快照

```json
{
  "fileId": "file-1",
  "path": "src/app.ts",
  "uri": "file:///.../src/app.ts",
  "languageId": "typescript",
  "hljsLanguage": "typescript",
  "eol": "\n",
  "capturedAtMs": 0,
  "initialContent": "const hello = 'world';\n",
  "initialSha256": "...",
  "initialLineCount": 2,
  "finalSha256": "...",
  "finalLineCount": 5
}
```

- `hljsLanguage` 已根据 VS Code `languageId` 与文件扩展名自动映射为 `highlight.js` 语言名（例如 `typescriptreact -> typescript`、`shellscript -> bash`、`html -> xml`、`markdown -> markdown`）。
- `capturedAtMs === 0` 表示录制开始时该文件即为初始打开状态；`capturedAtMs > 0` 表示录制中途首次切换或编辑该文件时捕获快照。

### `RecordingEvent` 事件类型

所有事件共享 `{ seq: number, t: number, type: string }`，`t` 为相对录制开始的毫秒时间戳：

1. `doc.open`: `{ seq, t, type: "doc.open", fileId }`
2. `doc.change`: `{ seq, t, type: "doc.change", fileId, reason?: "undo" | "redo", changes: TextChange[] }`
   - 每个 `TextChange` 为 `{ range: { start, end }, rangeOffset, rangeLength, text }`。
   - **重放规则**：对当前文档字符串 `content` **按 `changes` 数组顺序依次执行**：
     ```js
     content = content.slice(0, c.rangeOffset) + c.text + content.slice(c.rangeOffset + c.rangeLength);
     ```
   - `rangeOffset` 与 `rangeLength` 基于 JavaScript / VS Code UTF-16 代码单元偏移（正确支持中文与 Emoji）。
3. `doc.save`: `{ seq, t, type: "doc.save", fileId }`
4. `editor.active`: `{ seq, t, type: "editor.active", fileId: string | null }`
5. `editor.selection`: `{ seq, t, type: "editor.selection", fileId, kind?: "keyboard" | "mouse" | "command", selections: SelectionRange[] }`
6. `editor.viewport`: `{ seq, t, type: "editor.viewport", fileId, visibleRanges: LineRange[] }`
7. `marker`: `{ seq, t, type: "marker", label, fileId?: string, line?: number }`

---

## 2. `frames.json` 结构（面向 `hljs` / 视频帧渲染）

连续打字会产生大量细碎的 `doc.change` 事件。`frames.json` 按停顿间隔（默认 `diffFrameIdleGapMs = 800` ms）、保存、切文件与打点将事件合并成结构化的视觉关键帧（`DiffFrame`）。为控制文件体积，`frames.json` 不冗余存储 `previousContent` 与 `unifiedDiff`，需要时可通过 `dist/core.mjs` 中的 `getFramePreviousContent(frame)` 与 `formatFrameUnifiedDiff(frame)` 按需派生。

### `DiffFrame` 字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `index` | `number` | 帧序号（从 0 开始） |
| `t` | `number` | 该帧生效的起始时间戳（毫秒） |
| `endT` | `number` | 下一帧开始时间或录制总时长（毫秒） |
| `durationMs` | `number` | 该帧持续展示时长（`endT - t`） |
| `reason` | `"initial" \| "edit" \| "file-switch" \| "save" \| "marker"` | 触发成帧的原因 |
| `markerLabel` | `string?` | 当 `reason === "marker"` 时的标签名称 |
| `fileId` / `path` | `string` | 当前展示文件 ID 与路径 |
| `languageId` / `hljsLanguage` | `string` | VS Code 语言与对应的 `highlight.js` 语言名 |
| `content` | `string` | 该帧完整源码文本 |
| `lines` | `DiffLine[]` | 逐行结构化 diff：`{ type: "context" \| "added" \| "removed", oldLineNumber, newLineNumber, text }` |
| `changedLineNumbers` | `{ added: number[], modified: number[] }` | 当前 `content` 中新增与修改的 1-based 行号（可直接高亮整行背景） |
| `removedLineCount` | `number` | 本帧删除行数 |
| `selections` / `visibleRanges` | `array` | 该帧时刻的光标选区与可见行范围 |

---

## 3. 下游使用 `highlight.js` 生成画面的建议流程

1. 构建 `dist/core.mjs`（`npm run build`），读取 `frames.json`（或用 `buildDiffFrames` 从 `recording.json` 自定义合并粒度）。
2. 调用 `highlightLinesHtml(frame.content, frame.hljsLanguage)` 做整文件语法高亮并按行闭合跨行 `<span>` 标签（详见 [render-hljs-frames.mjs](./examples/render-hljs-frames.mjs)）。
3. 结合 `frame.changedLineNumbers.added` / `modified` 为高亮代码行叠加绿色/蓝色高亮条，或结合 `frame.lines` 渲染带 `-` 删除行的行内 Diff 画面。
4. 依据 `frame.t` 与 `frame.durationMs` 渲染成图片序列 / Web 动画 / Remotion / Puppeteer 帧，最后用 FFmpeg 将画面序列与 `audio.wav`（按 `audio.startOffsetMs` 偏移）合成为 MP4 视频。
