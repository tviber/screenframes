# ScreenFrames

**ScreenFrames** 是一个用于录制代码、Markdown 等文本讲解的 VS Code 插件。它会同步记录：

1. **开录时的源码快照**（`initialContent`、SHA-256 校验、语言及对应的 `highlight.js` 标识）
2. **带毫秒时间戳的代码与编辑器变化**（文本变更 `doc.change`、文件切换 `editor.active`、光标与选区 `editor.selection`、可视区域滚动 `editor.viewport`、保存 `doc.save`、手动章节打点 `marker`）
3. **同步麦克风音轨**（通过系统 `ffmpeg` 录制 `wav` / `m4a` / `ogg` / `mp3`，并记录音频与代码时间轴的对齐偏移 `startOffsetMs`）
4. **面向 `hljs` / 视频生成的 Diff 关键帧导出**（`frames.json`，含逐行 diff、新增/修改行号、Unified Diff 与持续时长）

插件还内置了 **Preview Player**，支持音画同步回放、Marker 跳转以及直接查看 `highlight.js` 语法高亮的 Diff 关键帧。

---

## 前置依赖：FFmpeg（用于录制麦克风）

如果只需录制代码变更，可以不安装 FFmpeg（插件会在无 FFmpeg 时提示切换为纯代码录制）。如需同步录制麦克风音轨，请安装 FFmpeg：

- **macOS**：
  ```bash
  brew install ffmpeg
  ```
  > 首次在 VS Code 中调用麦克风时，如遇权限错误，请在 **系统设置 -> 隐私与安全性 -> 麦克风** 中允许 Visual Studio Code 访问麦克风。
- **Windows**：
  安装 FFmpeg 并确保 `ffmpeg.exe` 在 `PATH` 中（或通过 `screenframes.ffmpegPath` 指定完整路径）。
- **Linux**：
  安装 `ffmpeg`（以及 PulseAudio / PipeWire `pactl`）。

---

## 快速使用

1. 打开工作区和要讲解的代码或 Markdown 文件。
2. 点击左下角状态栏的 **`$(record) ScreenFrames`**（或在左侧活动栏 **ScreenFrames** 面板点击录制按钮）开始录制。
3. 录制过程中：
   - 可随时编辑代码、切换文件、滚动或保存；
   - 按快捷键 `Cmd+Alt+M`（macOS）/ `Ctrl+Alt+M`（Windows/Linux）或点击状态栏 **`Marker`** 按钮添加章节打点。
4. 再次点击状态栏 **`REC mm:ss`** 停止录制。
5. 录制成果保存在 `.screenframes/<timestamp>_<title>/` 目录下：
   - `recording.json`：完整时间轴与无损源码事件流
   - `frames.json`：分组后的 Diff 关键帧（便于下游用 `highlight.js` 渲染画面）
   - `audio.wav`（或所选格式）：同步麦克风音轨

详细数据结构与回放规范请参阅 `FORMAT.md`。

---

## 下游使用 `highlight.js` 渲染示例

仓库提供了独立脚手架脚本 `examples/render-hljs-frames.mjs`，演示如何读取 `frames.json`（或 `recording.json`）并用 `highlight.js` 生成可与音轨同步查看的 HTML 分镜画面：

```bash
node examples/render-hljs-frames.mjs .screenframes/<recording-folder>
```

---

## 主要配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `screenframes.outputDir` | `".screenframes"` | 录制文件保存目录（相对工作区或绝对路径） |
| `screenframes.recordingScope` | `"visited"` | `"visited"` 记录访问/编辑过的文件；`"activeFileOnly"` 仅记录开录时的活动文件 |
| `screenframes.recordAudio` | `true` | 是否同步录制麦克风音轨 |
| `screenframes.ffmpegPath` | `""` | 自定义 `ffmpeg` 可执行文件路径（留空则自动探测） |
| `screenframes.audioDevice` | `"default"` | 麦克风设备 ID（可通过命令 `ScreenFrames: Select Microphone` 选择） |
| `screenframes.audioFormat` | `"wav"` | 音频保存格式：`wav` / `m4a` / `ogg` / `mp3` |
| `screenframes.audioSampleRate` | `48000` | 采样率：`16000` / `44100` / `48000` |
| `screenframes.audioChannels` | `1` | 声道数：`1`（单声道）/ `2`（立体声） |
| `screenframes.recordSelections` | `true` | 是否记录光标与文本选区变化 |
| `screenframes.recordViewport` | `true` | 是否记录编辑器可见行范围（滚动） |
| `screenframes.autoExportDiffFrames` | `true` | 停止录制时是否自动导出 `frames.json` |
| `screenframes.diffFrameIdleGapMs` | `800` | 生成 Diff 关键帧的编辑停顿合并阈值（毫秒） |

---

## 开发与测试

```bash
npm install
npm run typecheck
npm run build
npm test
npm run package
```
