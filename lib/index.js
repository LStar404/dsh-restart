/**
 * dsh-restart —— DSH 重启插件（host 半）。
 *
 * 背景：DSH Desktop 是「Electron 壳 + host 子进程」结构，插件树、profile、
 * cordis.patch.yml 都只在 host 启动时组装一次；而官方托盘/菜单里没有重启项
 * （「重启应用与 Host」只在 development 构建注册）。于是装完插件只能手动退出再开。
 *
 * 本插件提供一个安全的「重启 DSH」入口：
 *   - host 半注册 /dsh-restart/* 路由（同源 + 仅本机回环才放行）；
 *   - client 半在对话框工具行放一个按钮，点一下 = 重启；
 *   - 重启由 detached 的 PowerShell 助手完成：先结束 Electron 主进程，
 *     再结束本 host 进程，最后重新拉起 `DeepSeek Harness.exe`。
 *
 * 为什么这样做：插件运行在 host 子进程里，够不到 Electron 的 app.relaunch()，
 * 壳也没有给插件开「请重启」的 IPC（dshmarket 在桌面模式因此强制
 * allowRestart: false）。所以只能在进程外完成「杀壳 + 重新拉起」。
 *
 * @module dsh-restart
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

export const name = 'dsh-restart'

const ROUTE_PREFIX = '/dsh-restart'

/** 本机回环地址才算「用户自己点的」。 */
function isLoopback(address) {
	if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return true
	return typeof address === 'string' && address.startsWith('127.')
}

/** 同源校验：防止任意网页通过 CSRF 触发重启。 */
function sameOrigin(request) {
	const origin = request.headers.origin
	if (origin === undefined) return false
	const host = request.headers.host
	if (host === undefined) return false
	try {
		const parsed = new URL(origin)
		return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
	} catch {
		return false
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

/**
 * 运行环境判定。
 *
 * desktop：宿主是 Electron（process.versions.electron 存在），且父进程就是
 * 那个 Electron 可执行文件——即壳的主进程。
 * cli：`dsh web` 之类，host 自己就是服务器进程。
 */
export function detectMode(env = process.env, versions = process.versions) {
	if (versions.electron !== undefined) return 'desktop'
	if (env.DSH_DESKTOP === '1' || env.DSH_DESKTOP_HOST === '1') return 'desktop'
	return 'cli'
}

/** Electron 可执行文件路径；desktop 模式下 host 也跑在这个二进制的 node 模式里。 */
export function shellExecutable(execPath = process.execPath) {
	if (/\\DeepSeek Harness\.exe$/i.test(execPath)) return execPath
	if (/DeepSeek Harness/i.test(execPath)) return execPath
	return null
}

/**
 * Windows 上的重启助手脚本。
 *
 * 顺序很重要：
 *  1. 先杀壳主进程（-Force，不弹窗）；
 *  2. 再杀本 host 进程（壳死后 host 可能变成孤儿，自己不会退出）；
 *  3. 等端口/文件句柄释放后，用 start 拉起同一个 exe。
 *
 * 助手必须 detached + unref，否则它会跟着被一起杀掉。
 */
export function windowsRestartCommand({ shellPid, selfPid, exe, cwd, delayMs = 700 }) {
	const quote = (value) => String(value).replace(/'/g, "''")
	return [
		`Start-Sleep -Milliseconds ${delayMs}`,
		shellPid ? `Stop-Process -Id ${shellPid} -Force -ErrorAction SilentlyContinue` : '',
		selfPid ? `Stop-Process -Id ${selfPid} -Force -ErrorAction SilentlyContinue` : '',
		'Start-Sleep -Milliseconds 1500',
		`Start-Process -FilePath '${quote(exe)}' -WorkingDirectory '${quote(cwd)}'`,
	]
		.filter((line) => line !== '')
		.join('; ')
}

/** 把重启动作交给一个能活过本次退出的进程去执行。 */
export function scheduleDesktopRestart({
	shellPid = process.ppid,
	selfPid = process.pid,
	exe = shellExecutable() ?? process.execPath,
	cwd = process.cwd(),
	spawnImpl = spawn,
	platform = process.platform,
} = {}) {
	if (platform !== 'win32') {
		// 非 Windows：Electron 桌面版没有出，交给 CLI 分支即可。
		return { ok: false, reason: 'desktop-restart-is-windows-only' }
	}
	const script = windowsRestartCommand({ shellPid, selfPid, exe, cwd })
	const helper = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
		detached: true,
		stdio: 'ignore',
		windowsHide: true,
		env: process.env,
	})
	helper.unref?.()
	return { ok: true, helperPid: helper.pid ?? null, shellPid, selfPid, exe }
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

export function apply(ctx, _config = {}) {
	let restarting = false

	function status(request) {
		const mode = detectMode()
		const exe = shellExecutable()
		return {
			ok: true,
			mode,
			restarting,
			platform: process.platform,
			pid: process.pid,
			ppid: process.ppid,
			exe,
			supported: restarting === false && (mode !== 'desktop' || (process.platform === 'win32' && exe !== null)),
			loopback: isLoopback(request.socket?.remoteAddress),
		}
	}

	async function handleRestart(request, response) {
		if (!isLoopback(request.socket?.remoteAddress)) return send(response, 403, { error: 'restart is only allowed from this machine' })
		if (!sameOrigin(request)) return send(response, 403, { error: 'cross-origin restart refused' })
		if (restarting) return send(response, 409, { error: 'a restart is already in progress' })
		const body = await readJson(request)
		if (body?.confirm !== true) return send(response, 400, { error: 'confirm:true is required' })

		restarting = true
		const mode = detectMode()
		let result
		if (mode === 'desktop') {
			const exe = shellExecutable()
			if (process.platform !== 'win32') {
				restarting = false
				return send(response, 501, { error: 'desktop restart is implemented for Windows only' })
			}
			if (exe === null || !existsSync(exe)) {
				restarting = false
				return send(response, 500, { error: 'cannot locate the DeepSeek Harness executable' })
			}
			result = scheduleDesktopRestart({ exe, shellPid: process.ppid, selfPid: process.pid, cwd: process.cwd() })
		} else {
			result = scheduleCliRestart()
		}
		if (result?.ok !== true) {
			restarting = false
			return send(response, 500, { error: result?.reason ?? 'could not schedule the restart' })
		}
		return send(response, 200, { ok: true, mode, helperPid: result.helperPid ?? null, message: 'restarting' })
	}

	async function handler(request, response) {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1')
		const path = url.pathname
		if (path === `${ROUTE_PREFIX}/status` && request.method === 'GET') return send(response, 200, status(request))
		if (path === `${ROUTE_PREFIX}/restart` && request.method === 'POST') return handleRestart(request, response)
		return send(response, 404, { error: 'not found' })
	}

	ctx.inject(['webServer'], (hostCtx) => {
		const dispose = hostCtx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
		hostCtx.effect(() => dispose, 'dsh-restart: http routes')
	})
}
