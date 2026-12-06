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

const cmd = mod.windowsRestartCommand({ shellPid: 111, selfPid: 222, exe: "D:\\dsh\\DeepSeek Harness.exe", cwd: 'C:\\work' })
check('restart command kills shell first', cmd.indexOf('Stop-Process -Id 111') > -1 && cmd.indexOf('Stop-Process -Id 222') > cmd.indexOf('Stop-Process -Id 111'))
check('restart command relaunches exe', cmd.includes("Start-Process -FilePath 'D:\\dsh\\DeepSeek Harness.exe'"))

// 用假 spawn 验证 detached 调度，不真的执行
let spawned = null
const fakeSpawn = (file, args, options) => {
	spawned = { file, args, options }
	return { pid: 4242, unref() {} }
}
const plan = mod.scheduleDesktopRestart({
	exe: 'D:\\dsh\\DeepSeek Harness.exe',
	shellPid: 111,
	selfPid: 222,
	cwd: 'C:\\work',
	spawnImpl: fakeSpawn,
	platform: 'win32',
})
check('desktop plan spawns detached powershell', plan.ok === true && spawned?.file === 'powershell.exe' && spawned?.options?.detached === true && spawned?.options?.windowsHide === true)
check('desktop plan keeps helper pid', plan.helperPid === 4242)

// 路由：status 走 GET，restart 需要 confirm + 同源 + 回环
let handler = null
const fakeCtx = {
	inject: (deps, fn) => fn({ webServer: { register: (opts) => { handler = opts.handler; return () => {} } }, effect: () => {} }),
}
mod.apply(fakeCtx)
check('webServer route registered', typeof handler === 'function')

function fakeRequest({ method = 'GET', url = '/', origin, host, remoteAddress = '127.0.0.1', body }) {
	const listeners = {}
	const request = {
		method,
		url,
		headers: { origin, host },
		socket: { remoteAddress },
		on: (event, fn) => { (listeners[event] ??= []).push(fn) },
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

function fakeResponse() {
	const out = { status: 0, body: null, headers: null }
	return {
		writeHead: (status, headers) => { out.status = status; out.headers = headers },
		end: (text) => { out.body = text ? JSON.parse(text) : null },
		get out() { return out },
	}
}

async function run(request) {
	const response = fakeResponse()
	await handler(request, response)
	return response.out
}

const status = await run(fakeRequest({ url: '/dsh-restart/status', remoteAddress: '127.0.0.1' }))
check('GET /status 200', status.status === 200 && status.body?.ok === true, 'mode=' + status.body?.mode)

const crossOrigin = await run(fakeRequest({ method: 'POST', url: '/dsh-restart/restart', origin: 'https://evil.example', host: '127.0.0.1:3080', body: '{"confirm":true}' }))
check('cross-origin restart refused 403', crossOrigin.status === 403, JSON.stringify(crossOrigin.body))

const noConfirm = await run(fakeRequest({ method: 'POST', url: '/dsh-restart/restart', origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080', body: '{}' }))
check('restart without confirm refused 400', noConfirm.status === 400, JSON.stringify(noConfirm.body))

const remote = await run(fakeRequest({ method: 'POST', url: '/dsh-restart/restart', origin: 'http://x:1', host: 'x:1', remoteAddress: '10.0.0.9', body: '{"confirm":true}' }))
check('non-loopback restart refused 403', remote.status === 403, JSON.stringify(remote.body))

const failed = results.filter((r) => !r.ok)
console.log('\n' + (failed.length === 0 ? 'ALL PASS (' + results.length + ')' : failed.length + ' FAILED'))
process.exit(failed.length === 0 ? 0 : 1)
