// dsh-restart 离线自测（不触发真实重启）：node test/selftest.mjs
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const pluginPath = resolve(import.meta.dirname, '../lib/index.js')
const mod = await import(pathToFileURL(pluginPath).href)

const results = []
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail })
	console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
}

check('module name', mod.name === 'dsh-restart', String(mod.name))
check('detectMode desktop', mod.detectMode({}, { electron: '30.0.0' }) === 'desktop')
check('detectMode cli', mod.detectMode({}, {}) === 'cli')
check('shellExecutable finds exe', mod.shellExecutable('D:\\dsh\\DeepSeek Harness.exe') !== null)
check('shellExecutable rejects node', mod.shellExecutable('/usr/bin/node') === null)

// ── 请求对象 ───────────────────────────────────────────────────────────────
function fakeRequest({ method = 'GET', url = '/', origin, host, remoteAddress = '127.0.0.1', headers = {}, body } = {}) {
	const listeners = {}
	const request = {
		method,
		url,
		headers: { origin, host, ...headers },
		socket: { remoteAddress },
		on: (event, fn) => {
			;(listeners[event] ??= []).push(fn)
		},
		destroy: () => {},
	}
	if (body !== undefined) {
		setTimeout(() => {
			;(listeners.data ?? []).forEach((fn) => fn(Buffer.from(body)))
			;(listeners.end ?? []).forEach((fn) => fn())
		}, 0)
	}
	return request
}

// ── 鉴权矩阵：桌面转发形态必须放行，跨站/代理/远程必须拒绝 ────────────────
const desktopShape = fakeRequest({ remoteAddress: '127.0.0.1' })
check('desktop forwarded shape accepted', mod.trustedRestartRequest(desktopShape) === true)
check('isDesktopForwarded true for headerless loopback', mod.isDesktopForwarded(desktopShape) === true)

const browserSameOrigin = fakeRequest({ remoteAddress: '127.0.0.1', origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' })
check('same-origin browser accepted', mod.trustedRestartRequest(browserSameOrigin) === true)

const crossSite = fakeRequest({ remoteAddress: '127.0.0.1', origin: 'https://evil.example', host: '127.0.0.1:3080' })
check('cross-site origin refused', mod.trustedRestartRequest(crossSite) === false)

const appOrigin = fakeRequest({ remoteAddress: '127.0.0.1', origin: 'dsh-app://app', host: 'dsh-app' })
check('dsh-app origin refused (scheme not http)', mod.trustedRestartRequest(appOrigin) === false)

const proxied = fakeRequest({ remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '1.2.3.4' } })
check('proxied request refused', mod.trustedRestartRequest(proxied) === false)

const remotePeer = fakeRequest({ remoteAddress: '10.0.0.9' })
check('remote peer refused', mod.trustedRestartRequest(remotePeer) === false)

// ── 重启脚本内容 ───────────────────────────────────────────────────────────
const script = mod.windowsRestartScript({
	shellPid: 111,
	selfPid: 222,
	exe: 'D:\\dsh\\DeepSeek Harness.exe',
	cwd: 'D:\\dsh',
	logFile: 'C:\\Temp\\dsh-restart\\restart.log',
})
const iShell = script.indexOf('Stop-Process -Id 111')
const iSelf = script.indexOf('Stop-Process -Id 222')
const iLaunch = script.indexOf("Start-Process -FilePath 'D:\\dsh\\DeepSeek Harness.exe'")
check('script kills shell before self', iShell > -1 && iSelf > iShell)
check('script relaunches the exe', iLaunch > iSelf)
check('script logs to file', script.includes('restart.log'))
check('script removes its scheduled task', script.includes("schtasks /delete /tn 'DSHRestartHelper'"))

// ── 调度：计划任务优先，失败退回 detached ─────────────────────────────────
const calls = []
const fakeSpawnSync = (file, args) => {
	calls.push({ file, args })
	return { status: args[0] === '/create' || args[0] === '/run' ? 0 : 1 }
}
const fakeSpawn = (file, args, options) => {
	calls.push({ file, args, options })
	return { pid: 4242, unref() {} }
}
const viaTask = mod.scheduleDesktopRestart({
	exe: 'D:\\dsh\\DeepSeek Harness.exe',
	shellPid: 111,
	selfPid: 222,
	cwd: 'D:\\dsh',
	platform: 'win32',
	spawnImpl: fakeSpawn,
	spawnSyncImpl: fakeSpawnSync,
	writeFile: () => {},
	mkdir: () => {},
})
check('schedules through schtasks first', viaTask.ok === true && viaTask.via === 'schtasks')
check('creates then runs the task', calls.some((c) => c.args?.[0] === '/create') && calls.some((c) => c.args?.[0] === '/run'))

const calls2 = []
const fallback = mod.scheduleDesktopRestart({
	exe: 'D:\\dsh\\DeepSeek Harness.exe',
	shellPid: 111,
	selfPid: 222,
	cwd: 'D:\\dsh',
	platform: 'win32',
	spawnImpl: (file, args, options) => {
		calls2.push({ file, options })
		return { pid: 999, unref() {} }
	},
	spawnSyncImpl: () => ({ status: 1 }),
	writeFile: () => {},
	mkdir: () => {},
})
check('falls back to detached powershell', fallback.ok === true && fallback.via === 'detached' && calls2[0]?.options?.detached === true && calls2[0]?.options?.windowsHide === true)

// ── 路由 ───────────────────────────────────────────────────────────────────
let handler = null
const fakeCtx = {
	inject: (deps, fn) => fn({ webServer: { register: (opts) => { handler = opts.handler; return () => {} } }, effect: () => {} }),
}
mod.apply(fakeCtx)
check('webServer route registered', typeof handler === 'function')

function fakeResponse() {
	const out = { status: 0, body: null }
	return {
		writeHead: (status) => { out.status = status },
		end: (text) => { out.body = text ? JSON.parse(text) : null },
		get out() { return out },
	}
}
async function run(request) {
	const response = fakeResponse()
	await handler(request, response)
	return response.out
}

const status = await run(fakeRequest({ url: '/dsh-restart/status' }))
check('GET /status 200', status.status === 200 && status.body?.ok === true, 'mode=' + status.body?.mode)

const statusRemote = await run(fakeRequest({ url: '/dsh-restart/status', remoteAddress: '10.0.0.9' }))
check('GET /status refused off-machine', statusRemote.status === 403)

const logRoute = await run(fakeRequest({ url: '/dsh-restart/log' }))
check('GET /log 200', logRoute.status === 200 && typeof logRoute.body?.log === 'string')

const crossOrigin = await run(fakeRequest({ method: 'POST', url: '/dsh-restart/restart', origin: 'https://evil.example', host: '127.0.0.1:3080', body: '{"confirm":true}' }))
check('cross-origin restart refused 403', crossOrigin.status === 403, JSON.stringify(crossOrigin.body))

const noConfirm = await run(fakeRequest({ method: 'POST', url: '/dsh-restart/restart', body: '{}' }))
check('restart without confirm refused 400', noConfirm.status === 400, JSON.stringify(noConfirm.body))

const failed = results.filter((r) => !r.ok)
console.log('\n' + (failed.length === 0 ? 'ALL PASS (' + results.length + ')' : failed.length + ' FAILED'))
process.exit(failed.length === 0 ? 0 : 1)
