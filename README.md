# dsh-restart

[![CI](https://github.com/LStar404/dsh-restart/actions/workflows/ci.yml/badge.svg)](https://github.com/LStar404/dsh-restart/actions/workflows/ci.yml)

给 **DeepSeek Harness 桌面版**补一个「重启」按钮的插件。

## 为什么需要它

DSH Desktop 是「Electron 壳 + host 子进程」结构：插件树、`profile`、`cordis.patch.yml`
都只在 host 启动时组装一次。但官方版本里没有重启入口——

- 托盘右键菜单只有「打开应用 / 退出应用」；
- 应用菜单里的「重启应用与 Host」**只在 development 构建注册**，打包版看不到；
- 唯一会自动重启的两个地方是「应用更新 → 安装并重启」和崩溃恢复页。

于是装完插件、改完 profile 之后只能手动退出再打开。这个插件把这一步变成一个按钮。

## 做了什么

| 半边 | 内容 |
| --- | --- |
| host 半 | 注册 `/dsh-restart/status`、`/dsh-restart/restart` 两条路由，只用**本机回环 + 同源 + `confirm:true`** 三个条件都满足的请求才执行 |
| client 半 | 在对话框工具行左端（`conversation.input.left`）加一个「重启」按钮，点击二次确认后调用上面的接口 |

重启动作由一个 **Windows 计划任务** 里的 PowerShell 脚本完成（不是普通子进程——Electron/Chromium
的子进程在 Job Object 里，主进程一退出就可能连带被杀，那个「准备重新拉起」的助手还没跑就没了）。
顺序是：

1. 结束 Electron 壳主进程（`Stop-Process -Force`）；
2. 结束本 host 进程（壳死后它可能变成孤儿）；
3. 等壳真的退出（按 PID 轮询，最多约 5 秒）；
4. 用 **`explorer.exe`** 重新拉起同一个 `DeepSeek Harness.exe`（见下）；
5. 写日志到 `%TEMP%\dsh-restart\restart.log`，最后删掉自己那个计划任务。

> **为什么必须经 `explorer.exe` 拉起**：助手自己跑在 PowerShell 里，带着一个控制台句柄。
> 若直接 `Start-Process <exe>`，Windows 会把那个控制台交给新进程，于是 DSH 的 stdout
> （包含 host 的 `dsh web: http://127.0.0.1:<port>/?token=…` 横幅）会弹出一个黑框——
> 那个黑框关掉就等于杀掉应用。`explorer.exe` 是 GUI 进程、没有控制台，由它 ShellExecute
> 拉起 exe，就不会把控制台传下去。同理：**不要从 cmd / PowerShell 里启动 DSH**，
> 也会得到这样一个黑框。

> 为什么不在插件里直接 `app.relaunch()`：插件跑在 host 子进程里，够不到 Electron 的
> `app` 对象，壳也没有给插件开「请重启」的 IPC（插件市场 `dshmarket` 因此在桌面模式
> 强制 `allowRestart: false`，注释写明 *the shell remains responsible for restart*）。

`dsh web`（命令行版）下也支持：插件会用同一个 node 入口 detached 重新拉起自己。

## 鉴权

`POST /dsh-restart/restart` 只接受本机回环请求，并且：

- 不能带 `X-Forwarded-For` / `Forwarded` / `X-Real-IP`（经过代理一律拒绝）；
- `sec-fetch-site: cross-site` 直接拒绝；
- **`Origin` 缺失 → 放行**（桌面壳的 HTTP 代理会删掉 `Origin`，而浏览器发起的跨站
  POST 一定带 `Origin`，所以这个方向伪造不了）；
- `Origin` 存在时，必须与 `Host` 同为 http(s) 且同权威。

还要求显式 `{"confirm":true}`，同一时刻只允许一个重启（重复请求 409）。

> 上一版要求「`Host` 与 `Origin` 都缺失」才放行，结果一直 403：桌面代理删了 `Origin`，
> 但 `fetch()` 会按 URL 把 `Host` 补回来，到达 host 的真实形态是「有 `Host`、无 `Origin`」。

## 诊断

| 接口 | 用途 |
| --- | --- |
| `GET /dsh-restart/status` | 运行模式、pid/ppid、exe、是否正在重启、`lastResult`、`lastReject`（含被拒请求的头部形态） |
| `GET /dsh-restart/log` | 最近 60 行重启日志 |
| `GET /dsh-restart/whoami` | 回显这次请求的 `Host` / `Origin` / `sec-fetch-site` / 是否有 cookie |

被拒时 `/status` 的 `lastReject` 会记录原因与形态，例如：

```json
{"lastReject":{"reason":"origin-and-host-are-not-same-authority",
 "shape":{"host":"127.0.0.1:50457","origin":"https://evil.example","cookie":true}}}
```

## 出问题怎么查

`GET http://127.0.0.1:<port>/dsh-restart/log` 返回最近 60 行重启日志，或直接看
`%TEMP%\dsh-restart\restart.log`。常见情况：

| 日志 | 含义 |
| --- | --- |
| `launch failed: ...` | 拉不起来，通常是 exe 路径或权限问题 |
| 有 `launch issued` 但窗口没回来 | 新实例启动失败，看 `%TEMP%` 下 DSH 自己的日志 |
| 日志里有乱码或直接没有日志 | 旧版本插件；升级到 1.1.0+（脚本写 UTF-8 BOM，避免 PowerShell 5.1 按 ANSI 解码把换行吃掉） |

## 安装

### 桌面版插件管理器

**设置 → 插件 → 安装插件**，填 `https://github.com/LStar404/dsh-restart`，
装完重启一次应用（这一次还得手动），之后工具行就有「重启」按钮了。

### 命令行

```bash
dsh plugin --profile desktop add github:LStar404/dsh-restart
```

## 安全说明

- 路由只接受 `127.0.0.1` / `::1` 的请求，并要求 `Origin` 与 `Host` 同源，任何网页都无法通过 CSRF 触发重启；
- 必须显式提交 `{"confirm":true}`，避免误触；
- 同一时间只允许一个重启在进行（重复请求返回 409）；
- 重启会**中断正在运行的回合**——按钮点击前有二次确认，`window.confirm` 里写得很清楚。
  会话记录本身是落盘的，不会丢历史。

## 卸载

在插件页关闭或删除即可；卸载后重启入口随之消失，不会残留服务。

## 测试

```bash
node test/selftest.mjs      # 25 项：鉴权矩阵、脚本内容、调度分支、路由
node test/rehearsal.mjs     # Windows 端到端演练：假进程 + notepad，真跑一次计划任务
```

`selftest` 不触发重启。`rehearsal` 会短暂启动一个 `notepad` 当「新实例」，验证
「杀 → 等 → 拉起 → 写日志 → 自删任务」整条链路，跑完自动清理。CI 只跑 `selftest`
（Ubuntu）。

## License

MIT
