# ScreenFrames

**ScreenFrames** 是一个用于录制代码、Markdown 等文本讲解的 VS Code 插件。它会同步记录：

1. **开录时的源码快照**（`initialContent`、SHA-256 校验、语言及对应的 `highlight.js` 标识）
2. **带毫秒时间戳的代码与编辑器变化**（文本变更 `doc.change`、文件切换 `editor.active`、光标与选区 `editor.selection`、可视区域滚动 `editor.viewport`、保存 `doc.save`、手动章节打点 `marker`）
3. **同步麦克风音轨**（通过系统 `ffmpeg` 录制 `wav` / `m4a` / `ogg` / `mp3`，默认 48kHz 单声道，并记录音频与代码时间轴的对齐偏移 `startOffsetMs`）
4. **面向 `hljs` / 视频生成的 Diff 关键帧导出**（`frames.json`，含逐行 diff、新增/修改行号与持续时长）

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
  安装 FFmpeg 并确保 `ffmpeg.exe` 在 `PATH` 中（或通过 `screenframes.ffmpegPath` 指定完整路径）。使用默认配置时会自动解析首个可用 DirectShow 麦克风，也可通过 `ScreenFrames: Select Microphone` 手动指定。
- **Linux**：
  安装 `ffmpeg`（以及 PulseAudio / PipeWire `pactl`）。

---

## 快速使用

1. 打开左侧 **ScreenFrames** 面板，点击标题栏的 **Select Recording Scope**（文件图标），选择录制范围：
   - **Workspace**：选择一个已打开的工作区文件夹（支持多根工作区），只跟踪该目录内访问或编辑过的文本文件，不会扫描全部文件。
   - **Single File**：通过文件选择器指定一个文本文件。
   - **Multiple Files**：通过文件选择器多选文本文件；所有选中文件都会在开始时生成快照，包括没有打开编辑器标签的文件。
2. 点击标题栏 **Start Recording** 或左下角 **ScreenFrames** 开始；未选择范围时会先弹出选择器。范围在当前窗口内保留，空闲时可重新选择。单文件／多文件模式也支持工作区外的文件。
3. 录制过程中可编辑代码、滚动、保存，或点击 **Pause Recording** 暂停。暂停时麦克风停止采集、计时冻结；点击同一位置的 **Resume Recording** 继续。暂停期间的修改会在恢复点同步为一次内容变更，中间的操作不会录入。
4. 点击旁边的方形 **Stop Recording**（状态栏 **Stop**）结束并保存，暂停时也可以直接结束。暂停时直接结束不会保存暂停期间的修改。
5. 按 `Cmd+Alt+M`（macOS）/ `Ctrl+Alt+M`（Windows/Linux），或在面板更多菜单中选择 **Add Marker / Chapter** 添加章节打点。
6. 录制成果保存在所选工作区的 `.screenframes/<timestamp>_<title>/` 目录下（工作区外的文件使用插件全局存储目录；绝对 `outputDir` 优先）：
   - `recording.json`：完整时间轴与无损源码事件流
   - `meta.json`：轻量录制摘要（供侧边栏快速索引）
   - `frames.json`：分组后的 Diff 关键帧（便于下游用 `highlight.js` 渲染画面）
   - `audio.wav`（或所选格式）：同步麦克风音轨

详细数据结构与回放规范请参阅 `FORMAT.md`。

标题栏最多显示两个主要操作，位置固定：

| 状态 | 左侧操作 | 右侧操作 |
| --- | --- | --- |
| 空闲 | 选择范围 | 开始 |
| 录制中 | 暂停 | 结束并保存 |
| 已暂停 | 继续 | 结束并保存 |

麦克风设置、章节打点、刷新和打开目录位于更多菜单中。底部状态栏显示当前计时和暂停／继续操作，录制期间额外显示独立的结束按钮。布局参考 VS Code 官方 [Views](https://code.visualstudio.com/api/ux-guidelines/views)、[Status Bar](https://code.visualstudio.com/api/ux-guidelines/status-bar) 和 [Context Menus](https://code.visualstudio.com/api/ux-guidelines/context-menus) 指南，使用原生图标、主题颜色和键盘可访问控件。

---

## 下游使用 `highlight.js` 渲染示例

仓库提供了示例脚本 `examples/render-hljs-frames.mjs`（直接复用构建产物 `dist/core.mjs`），演示如何读取 `frames.json`（或 `recording.json`）并用 `highlight.js` 生成可与音轨同步查看的 HTML 分镜画面：

```bash
npm run build
node examples/render-hljs-frames.mjs .screenframes/<recording-folder>
```

---

## 主要配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `screenframes.outputDir` | `".screenframes"` | 录制文件保存目录（相对工作区或绝对路径） |
| `screenframes.recordingScope` | `"visited"` | 旧版程序化会话默认值；交互录制以范围选择器为准 |
| `screenframes.recordAudio` | `true` | 是否同步录制麦克风音轨 |
| `screenframes.ffmpegPath` | `""` | 自定义 `ffmpeg` 可执行文件路径（留空则自动探测） |
| `screenframes.audioDevice` | `"default"` | 麦克风设备 ID（可通过命令 `ScreenFrames: Select Microphone` 选择） |
| `screenframes.audioFormat` | `"wav"` | 音频保存格式：`wav` / `m4a` / `ogg` / `mp3` |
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
