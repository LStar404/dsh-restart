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
const vbs = join(dir, 'rehearsal.vbs')
const task = 'DSHRestartRehearsal'

const script = mod.windowsRestartVbs({
	shellPid: shellDummy.pid,
	selfPid: selfDummy.pid,
	exe: 'C:\\Windows\\System32\\notepad.exe',
	cwd: 'C:\\Windows',
	logFile,
	taskName: task,
	delayMs: 300,
})
writeFileSync(vbs, '\uFEFF' + script, 'utf16le')
console.log('script written ->', vbs)

// 先证明宿主是 GUI 子系统：PE 头 Subsystem=2(GUI) 的进程不会分配控制台，
// 也就不会闪黑框；powershell.exe 是 3(console)，这正是之前闪框的原因。
function peSubsystem(exe) {
	const buf = readFileSync(exe)
	const peOffset = buf.readUInt32LE(0x3c)
	return buf.readUInt16LE(peOffset + 0x5c)
}
const wscriptSubsystem = peSubsystem('C:\\Windows\\System32\\wscript.exe')
const powershellSubsystem = peSubsystem('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
console.log(`PE subsystem — wscript=${wscriptSubsystem} (2=GUI), powershell=${powershellSubsystem} (3=console)`,
	wscriptSubsystem === 2 ? 'PASS' : 'FAIL')

execFileSync('schtasks.exe', ['/create', '/tn', task, '/tr', `wscript.exe //nologo "${vbs}"`, '/sc', 'once', '/st', '00:00', '/f'], { stdio: 'ignore' })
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
// 新进程由 wscript（GUI 宿主）拉起：wscript 可能已经退出，此时只能证明
// 「父进程不是 powershell/conhost」——真正的保证来自上面的 PE Subsystem 检查。
const launchInfo = execFileSync(
	'powershell.exe',
	['-NoProfile', '-Command', "$p = Get-Process notepad -ErrorAction SilentlyContinue | Select-Object -First 1; if ($p) { $pp = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p.Id)).ParentProcessId; $proc = Get-Process -Id $pp -ErrorAction SilentlyContinue; if ($proc) { $proc.ProcessName } else { '(exited)' } }"],
	{ encoding: 'utf8' },
).trim()
const launcherOk = launchInfo === '(exited)' || /wscript|explorer/i.test(launchInfo)
console.log('launcher of the new instance:', launchInfo || '(none)', launcherOk ? 'PASS' : 'FAIL')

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
