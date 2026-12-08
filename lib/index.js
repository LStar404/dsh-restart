/**
 * dsh-restart —— DSH 重启插件（host 半）。
 *
 * 背景：DSH Desktop 是「Electron 壳 + host 子进程」结构，插件树、profile、
 * cordis.patch.yml 都只在 host 启动时组装一次；而官方托盘/菜单里没有重启项
 * （「重启应用与 Host」只在 development 构建注册）。于是装完插件只能手动退出再开。
 *
 * 本插件提供一个安全的「重启 DSH」入口：
 *   - host 半注册 /dsh-restart/* 路由；
 *   - client 半在对话框工具行放一个按钮，点一下 = 重启；
 *   - 重启交给 Windows 计划任务里的 PowerShell 脚本：先结束 Electron 主进程，
 *     再结束本 host 进程，等句柄释放后重新拉起 `DeepSeek Harness.exe`。
 *
 * 为什么用计划任务而不是普通 detached 子进程：Electron/Chromium 会把子进程放进
 * Job Object，主进程一退出，job 关闭可能连带杀掉所有后代——包括那个「准备重新
 * 拉起」的助手。由任务计划程序启动的进程不在这个 job 里，能活下来。
 *
 * 鉴权分两道，缺一不可：
 *   1. 宿主准入（composition 的 connection 服务）：0.2.2-rc.1 及更早用
 *      `connection.requestRejection(req)`，它做 Host/Origin 栅栏并要求调用方
 *      持有一个已认证的 Peer（登录 cookie / API token），返回 401/403 即拒绝；
 *      0.2.2-rc.2 起该 API 被 `webServer.register` 的 `auth` 选项取代（默认
 *      `required`），路由在 host 层就已准入，这里自动跳过。
 *   2. 本插件自己的判定：只接受本机回环请求，且必须满足下面之一
 *      - 浏览器同源（Origin 与 Host 一致，http/https）；
 *      - 桌面转发形态：桌面壳转发到内部 host 时会剥掉 Host 与 Origin，
 *        所以「无 Host 且无 Origin」+ 回环对端 = 用户自己在界面里点的。
 *   任何带 X-Forwarded-* 的请求都视为经过代理，一律拒绝。
 *
 * @module dsh-restart
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-restart'

const ROUTE_PREFIX = '/dsh-restart'
const TASK_NAME = 'DSHRestartHelper'
const LOG_DIR = join(tmpdir(), 'dsh-restart')
const LOG_FILE = join(LOG_DIR, 'restart.log')

/** 本机回环地址才算「用户自己点的」。 */
function isLoopback(address) {
	if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return true
	return typeof address === 'string' && address.startsWith('127.')
}

function hasForwardingTrace(headers) {
	return headers.forwarded !== undefined || headers['x-forwarded-for'] !== undefined || headers['x-real-ip'] !== undefined
}

/** 浏览器同源：Origin 与 Host 都必须是 http(s) 且一致。 */
export function isSameOrigin(request) {
	const origin = request.headers.origin
	const host = request.headers.host
	if (origin === undefined || host === undefined) return false
	try {
		const parsed = new URL(origin)
		return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
	} catch {
		return false
	}
}

/**
 * 允许执行重启的完整判定。
 *
 * 桌面壳的 HTTP 代理（protocol.handle('dsh-app') → 转发给内部 host）会先删掉
 * host / origin / cookie / sec-fetch-site 四个头，然后 `fetch(target)`——而 fetch
 * 会按 URL 把 Host 补回来。所以到达 host 的真实形态是：
 *   Host 存在（127.0.0.1:<port>）、Origin 缺失、sec-fetch-site 缺失、带 cookie。
 *
 * 因此不能用「Origin 必须与 Host 同源」或「Host 必须缺失」来判定。这里用能力
 * 上等价、但跨站浏览器伪造不了的规则：
 *   - 对端必须是回环；
 *   - 不能有任何 X-Forwarded-* / Forwarded 痕迹；
 *   - sec-fetch-site 若是 cross-site 直接拒；
 *   - Origin 缺失 → 放行（浏览器发起的跨站 POST 一定带 Origin）；
 *   - Origin 存在 → 必须与 Host 同源（http/https）。
 */
export function trustedRestartRequest(request) {
	if (!isLoopback(request.socket?.remoteAddress)) return false
	if (hasForwardingTrace(request.headers)) return false
	const site = request.headers['sec-fetch-site']
	if (site === 'cross-site') return false
	if (request.headers.origin === undefined) return true
	return isSameOrigin(request)
}

/** 被拒时把「看到的是什么」记下来，方便通过 /status 复查。 */
export function describeRequestShape(request) {
	return {
		peer: request.socket?.remoteAddress ?? null,
		host: request.headers.host ?? null,
		origin: request.headers.origin ?? null,
		secFetchSite: request.headers['sec-fetch-site'] ?? null,
		forwarded: hasForwardingTrace(request.headers),
		cookie: request.headers.cookie !== undefined,
	}
}

/** 拒绝原因（用于 lastReject）。 */
export function rejectReason(request) {
	if (!isLoopback(request.socket?.remoteAddress)) return 'peer-is-not-loopback'
	if (hasForwardingTrace(request.headers)) return 'request-came-through-a-proxy'
	if (request.headers['sec-fetch-site'] === 'cross-site') return 'sec-fetch-site-is-cross-site'
	return 'origin-and-host-are-not-same-authority'
}

/** 只读接口（status/log）的判定：回环即可，跨站读取已有 CORS 兜底。 */
export function trustedReadRequest(request) {
	return isLoopback(request.socket?.remoteAddress) && !hasForwardingTrace(request.headers)
}

/**
 * 宿主准入：把请求交给 composition 的 connection 服务判定。
 *
 * 0.2.2-rc.1 及更早：`requestRejection(req)` 返回 undefined（放行）或一个 HTTP
 * 状态码（403 = Host/Origin 栅栏没过，401 = 调用方没有已认证的 Peer）。
 * 0.2.2-rc.2 起该 API 被 `webServer.register` 的 `auth` 选项取代（默认
 * `required`），路由在 host 层就已完成准入，这里返回 undefined，不重复判。
 *
 * 准入检查自己抛错时既不放行也不崩：返回 500，让调用方看到「宿主没给答案」。
 */
export function hostRejection(connection, request) {
	if (typeof connection?.requestRejection !== 'function') return undefined
	try {
		return connection.requestRejection(request)
	} catch {
		return 500
	}
}

function readJson(request) {
	return new Promise((resolve) => {
		let body = ''
		request.on('data', (chunk) => {
			body += chunk
			if (body.length > 64 * 1024) request.destroy()
		})
		request.on('end', () => {
			try {
				resolve(JSON.parse(body || '{}'))
			} catch {
				resolve({})
			}
		})
		request.on('error', () => resolve({}))
	})
}

function send(response, status, payload) {
	const text = JSON.stringify(payload)
	response.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
		'content-length': Buffer.byteLength(text),
	})
	response.end(text)
}

/** 运行环境判定：Electron 里跑 = desktop。 */
export function detectMode(env = process.env, versions = process.versions) {
	if (versions.electron !== undefined) return 'desktop'
	if (env.DSH_DESKTOP === '1' || env.DSH_DESKTOP_HOST === '1') return 'desktop'
	return 'cli'
}

/** Electron 可执行文件路径；desktop 模式下 host 也跑在这个二进制的 node 模式里。 */
export function shellExecutable(execPath = process.execPath) {
	if (/DeepSeek Harness/i.test(execPath)) return execPath
	if (/\.exe$/i.test(execPath) && !/\\node\.exe$/i.test(execPath)) return execPath
	return null
}

/** VBScript 字符串字面量里的引号要写成两个。 */
const vbsQuote = (value) => String(value).replace(/"/g, '""')

/**
 * 重启脚本（VBScript）。
 *
 * 为什么是 VBS 而不是 PowerShell：计划任务启动 powershell.exe 时，Windows 仍会
 * 给它分配一个控制台窗口——重启时会闪一下黑框。wscript.exe 是纯 GUI 宿主，
 * 从根上没有控制台，它拉起的 exe 也就拿不到控制台（拿不到控制台，就不会出现
 * 「关掉黑框 = 杀掉应用」这种事）。
 *
 * 顺序：写日志 → taskkill 结束整棵 Electron 进程树 → 结束本 host
 * → 等句柄释放 → 用 Shell.Run 拉起同一个 exe → 校验并记日志 → 删掉自己这个任务。
 */
export function windowsRestartVbs({ shellPid, selfPid, exe, cwd, logFile = LOG_FILE, taskName = TASK_NAME, delayMs = 700 }) {
	return `Option Explicit
Dim LOG_FILE, EXE, CWD, SHELL_PID, SELF_PID, TASK_NAME
LOG_FILE = "${vbsQuote(logFile)}"
EXE = "${vbsQuote(exe)}"
CWD = "${vbsQuote(cwd)}"
SHELL_PID = ${Number(shellPid) || 0}
SELF_PID = ${Number(selfPid) || 0}
TASK_NAME = "${vbsQuote(taskName)}"

Dim fso, sh
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

Sub Note(msg)
  On Error Resume Next
  Dim handle
  Set handle = fso.OpenTextFile(LOG_FILE, 8, True)
  handle.WriteLine "[" & FormatDateTime(Now, 4) & "] " & msg
  handle.Close
End Sub

Note "helper start (wscript, no console)"
WScript.Sleep ${delayMs}
Note "killing the electron process tree of " & SHELL_PID
sh.Run "taskkill /PID " & SHELL_PID & " /T /F", 0, True
Note "stopping host " & SELF_PID
sh.Run "taskkill /PID " & SELF_PID & " /F", 0, True
WScript.Sleep 1800
Note "launching " & EXE & " (wscript is a GUI host: no console to inherit)"
On Error Resume Next
sh.Run """" & EXE & """", 1, False
If Err.Number <> 0 Then
  Note "launch failed: " & Err.Description
Else
  Note "launch issued"
End If
On Error GoTo 0
WScript.Sleep 1500
sh.Run "schtasks /delete /tn """ & TASK_NAME & """ /f", 0, True
Note "done"
`
}

function stamp() {
	return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

/**
 * 优先用计划任务执行脚本；`schtasks` 不可用（或没权限）时退回 detached 子进程。
 * 返回 { ok, via, taskName?, helperPid?, error? }。
 */
export function scheduleDesktopRestart({
	shellPid = process.ppid,
	selfPid = process.pid,
	exe = shellExecutable() ?? process.execPath,
	cwd = process.cwd(),
	platform = process.platform,
	spawnImpl = spawn,
	spawnSyncImpl = spawnSync,
	writeFile = writeFileSync,
	mkdir = mkdirSync,
	logFile = LOG_FILE,
} = {}) {
	if (platform !== 'win32') return { ok: false, reason: 'desktop-restart-is-windows-only' }
	const stampText = stamp()
	const scriptPath = join(tmpdir(), 'dsh-restart', `restart-${stampText}.vbs`)
	try {
		mkdir(join(tmpdir(), 'dsh-restart'), { recursive: true })
	} catch {
		/* 日志目录失败不影响重启 */
	}
	const script = windowsRestartVbs({ shellPid, selfPid, exe, cwd, logFile })
	try {
		// VBScript 只认 ANSI 或 UTF-16LE+BOM；UTF-8 会把非 ASCII 当非法字符
		// （实测报「无效字符」，脚本整段不执行）。
		writeFile(scriptPath, '\uFEFF' + script, 'utf16le')
	} catch (error) {
		return { ok: false, reason: 'cannot-write-helper-script: ' + String(error?.message ?? error) }
	}

	// 1) 计划任务：进程由任务计划程序托管，不在 Electron 的 job object 里。
	//    动作用 wscript.exe（GUI 宿主、无控制台）而不是 powershell.exe（会闪黑框）。
	try {
		const create = spawnSyncImpl('schtasks.exe', ['/create', '/tn', TASK_NAME, '/tr', `wscript.exe //nologo "${scriptPath}"`, '/sc', 'once', '/st', '00:00', '/f'], { windowsHide: true, timeout: 15000 })
		if (create?.status === 0) {
			const run = spawnSyncImpl('schtasks.exe', ['/run', '/tn', TASK_NAME], { windowsHide: true, timeout: 15000 })
			if (run?.status === 0) return { ok: true, via: 'schtasks+wscript', taskName: TASK_NAME, scriptPath }
			return { ok: true, via: 'schtasks-created-but-run-failed', taskName: TASK_NAME, scriptPath }
		}
	} catch {
		/* 落到下面的 detached 分支 */
	}

	// 2) 退回 detached 的 wscript（同样是 GUI 宿主，不产生控制台）
	try {
		const helper = spawnImpl('wscript.exe', ['//nologo', scriptPath], {
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
			env: process.env,
		})
		helper.unref?.()
		return { ok: true, via: 'detached-wscript', helperPid: helper.pid ?? null, scriptPath }
	} catch (error) {
		return { ok: false, reason: 'cannot-spawn-helper: ' + String(error?.message ?? error) }
	}
}

/** CLI 模式：用同一个 node 入口重新拉起自己，然后退出。 */
export function scheduleCliRestart({ spawnImpl = spawn, exit = (code) => process.exit(code) } = {}) {
	const argv = process.argv
	const entry = argv[1]
	if (typeof entry !== 'string' || entry.length === 0) return { ok: false, reason: 'no-entry-script' }
	let child
	try {
		child = spawnImpl(process.execPath, [...process.execArgv, ...argv.slice(1)], {
			detached: true,
			stdio: 'ignore',
			cwd: process.cwd(),
			env: process.env,
		})
		child.unref?.()
	} catch (error) {
		return { ok: false, reason: String(error?.message ?? error) }
	}
	setTimeout(() => exit(0), 400)
	return { ok: true, helperPid: child.pid ?? null }
}

/** 读日志尾部，供 /dsh-restart/log 调试用。 */
export function readLogTail(maxLines = 60, file = LOG_FILE) {
	try {
		if (!existsSync(file)) return ''
		const text = readFileSync(file, 'utf8')
		return text.split(/\r?\n/).filter((line) => line !== '').slice(-maxLines).join('\n')
	} catch {
		return ''
	}
}

export function apply(ctx, _config = {}) {
	let restarting = false
	let lastResult = null
	let lastReject = null
	let connection = null

	function status(request) {
		const mode = detectMode()
		const exe = shellExecutable()
		return {
			ok: true,
			mode,
			restarting,
			lastResult,
			lastReject,
			platform: process.platform,
			pid: process.pid,
			ppid: process.ppid,
			exe,
			supported: restarting === false && (mode !== 'desktop' || (process.platform === 'win32' && exe !== null)),
			loopback: isLoopback(request.socket?.remoteAddress),
		}
	}

	async function handleRestart(request, response) {
		if (!trustedRestartRequest(request)) {
			lastReject = { at: new Date().toISOString(), reason: rejectReason(request), shape: describeRequestShape(request) }
			return send(response, 403, { error: 'restart refused: ' + lastReject.reason, shape: lastReject.shape })
		}
		if (restarting) return send(response, 409, { error: 'a restart is already in progress' })
		const body = await readJson(request)
		if (body?.confirm !== true) return send(response, 400, { error: 'confirm:true is required' })

		const mode = detectMode()
		let result
		if (mode === 'desktop') {
			const exe = shellExecutable()
			if (process.platform !== 'win32') return send(response, 501, { error: 'desktop restart is implemented for Windows only' })
			if (exe === null || !existsSync(exe)) return send(response, 500, { error: 'cannot locate the DeepSeek Harness executable' })
			result = scheduleDesktopRestart({ exe, shellPid: process.ppid, selfPid: process.pid, cwd: process.cwd() })
		} else {
			result = scheduleCliRestart()
		}
		lastResult = result
		if (result?.ok !== true) return send(response, 500, { error: result?.reason ?? 'could not schedule the restart' })
		restarting = true
		return send(response, 200, { ok: true, mode, via: result.via ?? null, helperPid: result.helperPid ?? null, message: 'restarting' })
	}

	async function handler(request, response) {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1')
		const path = url.pathname
		// 第一道：宿主准入（登录 Peer / Host+Origin 栅栏）。新宿主上这一步在
		// webServer.register 的 auth 选项里已经完成，hostRejection 返回 undefined。
		const rejection = hostRejection(connection, request)
		if (rejection !== undefined) {
			lastReject = {
				at: new Date().toISOString(),
				reason: 'refused-by-host-admission:' + rejection,
				shape: describeRequestShape(request),
			}
			return send(response, rejection, { error: 'refused by host admission', status: rejection })
		}
		if (path === `${ROUTE_PREFIX}/status` && request.method === 'GET') {
			return trustedReadRequest(request) ? send(response, 200, status(request)) : send(response, 403, { error: 'forbidden' })
		}
		if (path === `${ROUTE_PREFIX}/log` && request.method === 'GET') {
			return trustedReadRequest(request) ? send(response, 200, { ok: true, log: readLogTail() }) : send(response, 403, { error: 'forbidden' })
		}
		if (path === `${ROUTE_PREFIX}/whoami` && request.method === 'GET') {
			return trustedReadRequest(request) ? send(response, 200, { ok: true, shape: describeRequestShape(request) }) : send(response, 403, { error: 'forbidden' })
		}
		if (path === `${ROUTE_PREFIX}/restart` && request.method === 'POST') return handleRestart(request, response)
		return send(response, 404, { error: 'not found' })
	}

	ctx.inject(['webServer', 'connection'], (hostCtx) => {
		connection = hostCtx.connection ?? null
		const dispose = hostCtx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
		hostCtx.effect(() => dispose, 'dsh-restart: http routes')
	})
}
