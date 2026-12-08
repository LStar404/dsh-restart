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

// ── 鉴权矩阵 ───────────────────────────────────────────────────────────────
// 桌面代理的真实形态：Host 被 fetch 补回、Origin/sec-fetch-site 被删、带 cookie。
const desktopProxyShape = fakeRequest({ remoteAddress: '127.0.0.1', host: '127.0.0.1:50457', headers: { cookie: 'dsh=1' } })
check('desktop proxy shape (Host, no Origin) accepted', mod.trustedRestartRequest(desktopProxyShape) === true)

const headerless = fakeRequest({ remoteAddress: '127.0.0.1' })
check('headerless loopback accepted', mod.trustedRestartRequest(headerless) === true)

const browserSameOrigin = fakeRequest({ remoteAddress: '127.0.0.1', origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' })
check('same-origin browser accepted', mod.trustedRestartRequest(browserSameOrigin) === true)

const crossSite = fakeRequest({ remoteAddress: '127.0.0.1', origin: 'https://evil.example', host: '127.0.0.1:3080' })
check('cross-site origin refused', mod.trustedRestartRequest(crossSite) === false)

const appOrigin = fakeRequest({ remoteAddress: '127.0.0.1', origin: 'dsh-app://app', host: 'dsh-app' })
check('dsh-app origin refused (scheme not http)', mod.trustedRestartRequest(appOrigin) === false)

const crossSiteFetch = fakeRequest({ remoteAddress: '127.0.0.1', host: '127.0.0.1:50457', headers: { 'sec-fetch-site': 'cross-site' } })
check('sec-fetch-site cross-site refused even without Origin', mod.trustedRestartRequest(crossSiteFetch) === false)

const proxied = fakeRequest({ remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '1.2.3.4' } })
check('proxied request refused', mod.trustedRestartRequest(proxied) === false)

const remotePeer = fakeRequest({ remoteAddress: '10.0.0.9' })
check('remote peer refused', mod.trustedRestartRequest(remotePeer) === false)

check('rejectReason names the cause', mod.rejectReason(crossSite).includes('origin') && mod.rejectReason(remotePeer).includes('loopback'))
check('describeRequestShape reports what arrived', (() => {
	const shape = mod.describeRequestShape(desktopProxyShape)
	return shape.host === '127.0.0.1:50457' && shape.origin === null && shape.cookie === true
})())

// ── 宿主准入（connection.requestRejection；新宿主上该 API 被 auth 选项取代）──
check('no connection service = no host admission', mod.hostRejection(undefined, headerless) === undefined)
check('host admission allows (undefined)', mod.hostRejection({ requestRejection: () => undefined }, headerless) === undefined)
check('host admission refusal is passed through', mod.hostRejection({ requestRejection: () => 401 }, headerless) === 401)
check('host admission never throws', mod.hostRejection({ requestRejection: () => { throw new Error('boom') } }, headerless) === 500)

// ── 重启脚本内容（VBScript，由 wscript 执行：GUI 宿主，没有控制台）────────
const script = mod.windowsRestartVbs({
	shellPid: 111,
	selfPid: 222,
	exe: 'D:\\dsh\\DeepSeek Harness.exe',
	cwd: 'D:\\dsh',
	logFile: 'C:\\Temp\\dsh-restart\\restart.log',
})
const iShell = script.indexOf('taskkill /PID " & SHELL_PID & " /T /F')
const iSelf = script.indexOf('taskkill /PID " & SELF_PID')
const iLaunch = script.indexOf('sh.Run """" & EXE & """", 1, False')
check('vbs kills the electron tree before self', iShell > -1 && iSelf > iShell)
check('vbs relaunches the exe', iLaunch > iSelf)
check('vbs logs to file', script.includes('restart.log') && script.includes('Sub Note'))
check('vbs removes its scheduled task', script.includes('schtasks /delete /tn'))
check('vbs is a valid vbs skeleton', script.startsWith('Option Explicit'))

// ── 调度：计划任务（wscript 动作）优先，失败退回 detached wscript ─────────
const calls = []
const written = []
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
	writeFile: (...args) => written.push(args),
	mkdir: () => {},
})
check('schedules through schtasks first', viaTask.ok === true && viaTask.via === 'schtasks+wscript')
check('creates then runs the task', calls.some((c) => c.args?.[0] === '/create') && calls.some((c) => c.args?.[0] === '/run'))
check('task action is wscript, not powershell', calls.some((c) => c.args?.[0] === '/create' && c.args.some((a) => String(a).startsWith('wscript.exe'))) && !calls.some((c) => c.args?.some((a) => String(a).includes('powershell'))))
check('helper script written as utf16le with BOM', written[0]?.[2] === 'utf16le' && String(written[0]?.[1]).startsWith('\uFEFF'))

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
check('falls back to detached wscript', fallback.ok === true && fallback.via === 'detached-wscript' && calls2[0]?.file === 'wscript.exe' && calls2[0]?.options?.detached === true && calls2[0]?.options?.windowsHide === true)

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

// ── 路由：宿主准入先于本插件判定 ───────────────────────────────────────────
let admittedHandler = null
mod.apply({
	inject: (deps, fn) => fn({
		webServer: { register: (opts) => { admittedHandler = opts.handler; return () => {} } },
		connection: { requestRejection: () => 401 },
		effect: () => {},
	}),
})
const hostDenied = fakeResponse()
await admittedHandler(fakeRequest({ url: '/dsh-restart/status' }), hostDenied)
check('route refuses when host admission rejects', hostDenied.out.status === 401, JSON.stringify(hostDenied.out.body))

let deniedByHostOnRestart = fakeResponse()
await admittedHandler(fakeRequest({ method: 'POST', url: '/dsh-restart/restart', body: '{"confirm":true}' }), deniedByHostOnRestart)
check('restart refused by host admission too', deniedByHostOnRestart.out.status === 401)

const failed = results.filter((r) => !r.ok)
console.log('\n' + (failed.length === 0 ? 'ALL PASS (' + results.length + ')' : failed.length + ' FAILED'))
process.exit(failed.length === 0 ? 0 : 1)
