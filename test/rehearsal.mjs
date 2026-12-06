// 端到端演练（Windows）：用假进程 + notepad 当 exe，在计划任务里跑一遍真实的 restart 脚本。
// 不接触 DSH 进程，只验证脚本的 杀→等→拉起→写日志→自删任务 这条链路。
import { spawn, execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const vendor = resolve(import.meta.dirname, '../lib/index.js')
const mod = await import(pathToFileURL(vendor).href)

const dummy = (label) =>
	new Promise((res) => {
		const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
		console.log(`spawned dummy ${label} pid=${child.pid}`)
		res(child)
	})

const shellDummy = await dummy('shell')
await new Promise((r) => setTimeout(r, 300))
const selfDummy = await dummy('host')

const dir = join(tmpdir(), 'dsh-restart')
mkdirSync(dir, { recursive: true })
const logFile = join(dir, 'rehearsal.log')
const ps1 = join(dir, 'rehearsal.ps1')
const task = 'DSHRestartRehearsal'

const script = mod.windowsRestartScript({
	shellPid: shellDummy.pid,
	selfPid: selfDummy.pid,
	exe: 'C:\\Windows\\System32\\notepad.exe',
	cwd: 'C:\\Windows',
	logFile,
	taskName: task,
	delayMs: 300,
})
writeFileSync(ps1, '\uFEFF' + script, 'utf8')
console.log('script written ->', ps1)

execFileSync('schtasks.exe', ['/create', '/tn', task, '/tr', `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${ps1}"`, '/sc', 'once', '/st', '00:00', '/f'], { stdio: 'ignore' })
execFileSync('schtasks.exe', ['/run', '/tn', task], { stdio: 'ignore' })
console.log('task started, waiting 8s...')
await new Promise((r) => setTimeout(r, 8000))

console.log('\n--- log ---')
console.log(existsSync(logFile) ? readFileSync(logFile, 'utf8').trim() : '(no log!)')

const alive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}
console.log('\n--- assertions ---')
console.log('dummy shell killed:', alive(shellDummy.pid) === false ? 'PASS' : 'FAIL')
console.log('dummy host killed:', alive(selfDummy.pid) === false ? 'PASS' : 'FAIL')

const notepads = execFileSync('powershell.exe', ['-NoProfile', '-Command', "@(Get-Process notepad -ErrorAction SilentlyContinue).Count"], { encoding: 'utf8' }).trim()
console.log('notepad launched (count):', notepads, Number(notepads) > 0 ? 'PASS' : 'FAIL')

// 关键断言：新进程必须由 explorer.exe 拉起（GUI 宿主、无控制台），
// 否则 DSH 会继承脚本的控制台，重启时闪一个黑框。
const parentName = execFileSync(
	'powershell.exe',
	['-NoProfile', '-Command', "$p = Get-Process notepad -ErrorAction SilentlyContinue | Select-Object -First 1; if ($p) { (Get-Process -Id (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p.Id)).ParentProcessId).ProcessName }"],
	{ encoding: 'utf8' },
).trim()
console.log('launcher of the new instance:', parentName, /explorer/i.test(parentName) ? 'PASS' : 'FAIL')

let taskGone = false
try {
	execFileSync('schtasks.exe', ['/query', '/tn', task], { stdio: 'ignore' })
} catch {
	taskGone = true
}
console.log('task self-deleted:', taskGone ? 'PASS' : 'FAIL')

execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Stop-Process -Name notepad -Force -ErrorAction SilentlyContinue'], { stdio: 'ignore' })
for (const child of [shellDummy, selfDummy]) {
	try {
		child.kill()
	} catch {}
}
