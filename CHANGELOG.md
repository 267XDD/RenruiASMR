# 更新日志

本项目的所有重要变更都记录在这里。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.1.0] - 2026-12-08

这是一次**针对 Cloudflare 认证问题的根治性更新**。前两次修复都只治标，这次从客户端指纹层面解决，
并让软件自己具备诊断能力 —— 以后再遇到验证问题，不需要改代码。

### 新增

- **统一浏览器身份**（`electron/browser-identity.js`）
  把 `User-Agent`、`navigator.userAgent`、`navigator.userAgentData`、`sec-ch-ua` 四层特征
  统一成一套自洽的 Chrome 身份，版本号从 Electron 内核自动推导。
- **站点自检**（设置 → 站点连接）
  一键报告状态码、挑战类型、Cookie 列表、`cf_clearance` 剩余时间、当前 UA、代理出口。
  每种失败都有可执行的中文提示，不再是一句笼统的「验证失败」。
- **清除验证缓存**按钮
  一键丢弃 Cookie 与连接，换代理节点后不用重启软件。
- **回归测试**（`test/`）
  用本地 mock 站点模拟 Cloudflare 的各种响应，25 项断言覆盖挑战、封锁、404、网络中断、取消验证等路径。

### 修复

- **中文 app name 导致永久卡「请稍候…」的真正原因**
  不是 Cloudflare「讨厌中文」，而是 Electron 把 app name 写进 UA，
  中文被按 Latin-1 编码发出变成乱码（`äººçASMR/33.4.11`）。
  真实浏览器永远不会发出这种 UA —— 这是确定性硬信号。
  现在所有出口都使用统一的 Chrome UA。
- **只改 UA 不改 Client Hints，反而更像伪装**
  实测 `session.setUserAgent()` 只能改 UA 字符串，`userAgentData.brands` 里仍是 `Chromium`、没有 `Google Chrome`。
  现在通过 CDP `Emulation.setUserAgentOverride` 同步改写，保证三层一致。
- **隐藏窗口过不了 Turnstile**
  改为分级打扰：先隐藏跑 25 秒走自动挑战，只有识别出 Turnstile 或超时才显示窗口并抢焦点；
  验证通过后自动最小化。
- **451 地区封锁被误当成验证失败**
  现在明确区分：451 立即失败并提示换节点（不重试、不浪费两分钟），
  网络中断 4 秒内快速失败。
- **验证中途点「清除验证缓存」会留下「验证超时」的假错误**
  新增验证代次（epoch）机制，取消后正在跑的验证会安静退出，不覆盖状态。
- **主窗口的图片/试听请求也带着 Electron UA**
  主窗口的 `session` 与 `webContents` 同样套用统一身份。

### 变更

- 设置页新增「站点连接」卡片，`docs/settings.png` 同步更新。
- 打包脚本排除 `test/` 目录，发行包体积略减。
- `package.json`：包名改为 `renrui-asmr`，版本 `1.1.0`，补充 `repository` / `homepage` / `test` 脚本。
- README 重写：补充站点自检用法、Cloudflare 常见问题排查、致谢。
- 补上 `LICENSE`（MIT）。

### 已知问题

- 打包版内置的 ffmpeg 首次运行需要解压（约 32MB → 87MB），会有几秒延迟，属正常。
- 若用户开着 DevTools，CDP 身份覆盖会挂载失败（同一 target 只能挂一个调试器），
  此时 UA 头仍由 session 兜底为 Chrome，只是 Client Hints 退回 Chromium 原样。
  自检面板的「身份警告」会提示这一点。

---

## [1.0.0] - 2026-12-07

首个公开版本。

### 新增

- 首页 / 分类 / 标签 / 声优 / 搜索 五种浏览方式，均支持翻页
- 作品详情页，内置 HLS 试听（可拖动、按章节跳转）
- HLS 音频下载：分片并发下载 → ffmpeg 无损封装为 M4A，或转码为 MP3
- 下载任务管理：进度 / 速度 / 剩余时间，支持暂停、继续、取消、重试、移除
- 本地库：扫描下载目录，显示封面，调用系统播放器打开
- 下载历史：记录开始/完成时间、体积、格式、时长、保存路径
- 封面与元数据自动嵌入音频文件
- 网络代理：自动跟随系统 / 手动指定 / 强制直连
- 内置 ffmpeg（压缩存放，首次使用时解压）
