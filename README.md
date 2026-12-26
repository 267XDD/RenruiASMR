# 人瑞 ASMR · RenruiASMR 1.3.0

Windows x64 桌面音频下载器。用中文界面浏览 JapaneseASMR、试听作品并保存音频，也可以直接管理已有的本地音频。

[下载 Windows 便携版](https://github.com/267XDD/RenruiASMR/releases/latest) · [更新日志](CHANGELOG.md) · [反馈问题](https://github.com/267XDD/RenruiASMR/issues)

在发布页选择 `RenruiASMR-win32-x64.zip`，完整解压后运行 `RenruiASMR.exe`。不要只复制 EXE，也不需要另外安装 Node.js。升级前退出旧版，把新版解压到新目录，保留原来的音频目录。

## 界面预览

点击图片查看大图。作品封面已做像素化打码，私人目录和文件信息已脱敏。首页、详情与试听、标签和声优页展示 1.3.0 最新布局，其余功能沿用上一版截图。

| 首页 | 详情与试听 |
| --- | --- |
| ![首页](docs/home.png) | ![详情与试听](docs/detail.png) |
| **分类** | **标签** |
| ![分类](docs/categories.png) | ![标签](docs/tags.png) |
| **声优** | **本地库** |
| ![声优](docs/voice-actors.png) | ![本地库](docs/library.png) |
| **下载任务** | **下载历史** |
| ![下载任务](docs/downloads.png) | ![下载历史](docs/history.png) |
| **下载确认** | **设置** |
| ![下载确认](docs/dl-modal.png) | ![设置](docs/settings.png) |

## 浏览与试听

- 每页最多 16 部作品。可按分类、简体中文标签目录或按作品分级浏览声优，也支持多标签并集与「标签 + 声优 + 分级」跨条件交集筛选，后台自动查全并缓存结果。
- 顶部搜索、标签搜索和声优搜索框均保留最近 12 条搜索历史，提供本地即时联想，搜索框支持右键剪切、复制和粘贴。
- RJ 号与日文声优名分行显示。多人作品可分别点击已匹配的声优名，查看对应作品；声优页与标签页共用流式归档核对，翻页优先复用短时缓存。
- 打开作品详情即可试听、跳转曲目，点击中文标签可复制。支持 HLS 与页面直接声明的普通音视频直链，选择「下载音频」后可单独指定保存位置。

## 本地库

- 在封面网格和紧凑列表间切换，应用会记住视图。可按文件名或文件夹筛选，按修改时间、名称或文件大小排序。
- 点击封面或标题用系统播放器打开音频，点击文件夹图标定位文件。扫描范围是当前下载目录及其子目录。
- 声优行优先读取音频的艺术家标签和文件名中的 CV。匹配日文名时会加载站点声优索引；缺少署名时可能用 RJ 号查询站点。不会上传本地音频或改写文件，无法确认的名字留空。

## 下载与设置

| 选项 | 说明 |
| --- | --- |
| M4A | 直接封装 AAC 音频，不重新编码 |
| MP3 | 转码为 320 kbps，适合需要 MP3 的播放器 |
| 封面与信息 | 可选嵌入封面、作品名、声优、社团等信息；支持 HLS 与普通音视频直链，仅提取保存音轨 |
| 下载任务 | 弹性并发分片池（默认 12 并发，重试自动断点续传），查看进度、下载历史和文件位置 |
| 网络 | 支持系统代理、自定义代理或直连。连接异常时可在设置中运行站点自检 |

默认下载目录：`%USERPROFILE%\Downloads\JapaneseASMR`。配置文件：`%APPDATA%\RenruiASMR\config.json`。

## 开发与测试

建议使用 Windows x64、Node.js 24 和 npm。源码运行时，将 FFmpeg 放到 `vendor/ffmpeg/ffmpeg.exe`，或在设置里指定路径。要向便携版内嵌 FFmpeg，请使用前一种方式。

```powershell
npm ci
npm start
```

| 命令 | 用途 |
| --- | --- |
| `npm run test:works` | 检查声优解析、标签、分页和本地库逻辑 |
| `npm test` | 运行上述测试及 Electron 本地模拟站点测试 |
| `npm run pack` | 打包到 `dist/RenruiASMR-win32-x64/` |

请仅下载有权保存的内容，支持原作者，不要二次分发作品。

## 致谢

[Electron](https://github.com/electron/electron) · [FFmpeg](https://ffmpeg.org/) · [hls.js](https://github.com/video-dev/hls.js) · [Geist](https://github.com/vercel/geist-font) · [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC)
