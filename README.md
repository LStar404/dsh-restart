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

重启动作由一个 detached 的 PowerShell 助手完成，顺序是：

1. 结束 Electron 壳主进程（`Stop-Process -Force`）；
2. 结束本 host 进程（壳死后它可能变成孤儿）；
3. 等约 1.5 秒让端口与文件句柄释放；
4. 用 `Start-Process` 重新拉起同一个 `DeepSeek Harness.exe`。

> 为什么不在插件里直接 `app.relaunch()`：插件跑在 host 子进程里，够不到 Electron 的
> `app` 对象，壳也没有给插件开「请重启」的 IPC（插件市场 `dshmarket` 因此在桌面模式
> 强制 `allowRestart: false`，注释写明 *the shell remains responsible for restart*）。

`dsh web`（命令行版）下也支持：插件会用同一个 node 入口 detached 重新拉起自己。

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
node test/selftest.mjs
```

离线自测，不触发真实重启：校验命令生成顺序、「先生壳后自杀再拉起」、detached 调度，
以及三条路由的鉴权（回环 / 同源 / `confirm:true`）。CI 在 Node 20 与 22 上跑同一份测试。

## License

MIT
