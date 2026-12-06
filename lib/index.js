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
 * 鉴权：只接受本机回环请求，且必须满足下面之一
 *   - 浏览器同源（Origin 与 Host 一致，http/https）；
 *   - 桌面转发形态：桌面壳转发到内部 host 时会剥掉 Host 与 Origin，
 *     所以「无 Host 且无 Origin」+ 回环对端 = 用户自己在界面里点的。
 * 任何带 X-Forwarded-* 的请求都视为经过代理，一律拒绝。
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

const psQuote = (value) => String(value).replace(/'/g, "''")

/**
 * 重启脚本：由计划任务启动，所以能活过 Electron 主进程的退出。
 *
 * 顺序：写日志 → 停壳主进程 → 停本 host → 等主进程真的消失（最多 10s）
 * → 拉起同一个 exe → 校验并再记一行日志 → 删掉自己这个计划任务。
 */
export function windowsRestartScript({ shellPid, selfPid, exe, cwd, logFile = LOG_FILE, taskName = TASK_NAME, delayMs = 700 }) {
	return `$ErrorActionPreference = 'SilentlyContinue'
$log = '${psQuote(logFile)}'
function Note($m) { Add-Content -Path $log -Value ('[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss.fff'), $m) }
Note "helper start (pid $PID, task)"
Start-Sleep -Milliseconds ${delayMs}
# 用 taskkill /T 结束整棵 Electron 进程树（主进程 + 渲染/GPU/网络进程 + 本 host）。
# 助手自己由计划任务托管，不在那棵树里，所以不会被连坐——这正是用计划任务的原因。
Note 'killing the electron process tree of ${shellPid}'
taskkill /PID ${shellPid} /T /F 2>&1 | Out-Null
Note 'stopping host ${selfPid}'
Stop-Process -Id ${selfPid} -Force
Start-Sleep -Milliseconds 900
# wait for the shell to really exit (Get-Process by PID is much faster than Get-CimInstance)
for ($i = 0; $i -lt 15; $i++) {
  if (-not (Get-Process -Id ${shellPid} -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 300
}
Note ('launching ' + '${psQuote(exe)}' + ' via explorer')
try {
  # 关键：不要用 Start-Process exe——本脚本自己带控制台，Windows 会把那个控制台
  # 句柄交给新进程，于是 DSH 的 stdout（含 host 的 dsh web: 横幅）会弹出一个黑框，
  # 关掉黑框就等于杀掉应用。explorer.exe 是 GUI 进程、没有控制台，由它 ShellExecute
  # 拉起 exe 就不会把控制台传下去。
  Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + '${psQuote(exe)}' + '"') -ErrorAction Stop
  Note 'launch issued (explorer)'
} catch {
  Note ('launch via explorer failed, falling back to Start-Process: ' + $_.Exception.Message)
  try {
    Start-Process -FilePath '${psQuote(exe)}' -WorkingDirectory '${psQuote(cwd)}' -ErrorAction Stop
    Note 'launch issued (fallback)'
  } catch {
    Note ('launch failed: ' + $_.Exception.Message)
  }
}
Start-Sleep -Milliseconds 2000
$after = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
Note ('relaunch check: ' + $after.Count + ' process(es) named DeepSeek Harness')
schtasks /delete /tn '${psQuote(taskName)}' /f | Out-Null
Note 'done'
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
	const scriptPath = join(tmpdir(), 'dsh-restart', `restart-${stampText}.ps1`)
	try {
		mkdir(join(tmpdir(), 'dsh-restart'), { recursive: true })
	} catch {
		/* 日志目录失败不影响重启 */
	}
	const script = windowsRestartScript({ shellPid, selfPid, exe, cwd, logFile })
	try {
		// PowerShell 5.1 reads a BOM-less .ps1 with the system ANSI code page; a
		// non-ASCII byte can then swallow the following newline (实测：注释里的
		// 中文把换行吃掉，for 循环整行变成注释，脚本报 “Unexpected token }”）。
		// 写入 UTF-8 BOM 让 5.1 正确识别编码，双保险。
		writeFile(scriptPath, '\uFEFF' + script, 'utf8')
	} catch (error) {
		return { ok: false, reason: 'cannot-write-helper-script: ' + String(error?.message ?? error) }
	}

	// 1) 计划任务：进程由任务计划程序托管，不在 Electron 的 job object 里。
	try {
		const create = spawnSyncImpl('schtasks.exe', ['/create', '/tn', TASK_NAME, '/tr', `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}"`, '/sc', 'once', '/st', '00:00', '/f'], { windowsHide: true, timeout: 15000 })
		if (create?.status === 0) {
			const run = spawnSyncImpl('schtasks.exe', ['/run', '/tn', TASK_NAME], { windowsHide: true, timeout: 15000 })
			if (run?.status === 0) return { ok: true, via: 'schtasks', taskName: TASK_NAME, scriptPath }
			return { ok: true, via: 'schtasks-created-but-run-failed', taskName: TASK_NAME, scriptPath }
		}
	} catch {
		/* 落到下面的 detached 分支 */
	}

	// 2) 退回 detached 子进程
	try {
		const helper = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
			env: process.env,
		})
		helper.unref?.()
		return { ok: true, via: 'detached', helperPid: helper.pid ?? null, scriptPath }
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

	ctx.inject(['webServer'], (hostCtx) => {
		const dispose = hostCtx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
		hostCtx.effect(() => dispose, 'dsh-restart: http routes')
	})
}
