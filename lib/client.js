/**
 * dsh-restart —— 浏览器半。
 *
 * 在对话框工具行左端放一个「重启」按钮：点一下 → 二次确认 → POST
 * /dsh-restart/restart。host 半交给计划任务里的 PowerShell 完成
 * 「结束壳 → 拉起新实例」，所以按钮点完页面会先断开，随后应用重新出现。
 */
window.__ModuleLoader__.load({
	id: 'dsh-restart',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports

		const React = require('react')
		const NS = 'dsh-restart'

		async function call(path, payload) {
			const init =
				payload === undefined
					? { cache: 'no-store' }
					: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }
			const res = await fetch(path, init)
			let data = null
			try {
				data = await res.json()
			} catch {
				/* 非 JSON：保持 null */
			}
			if (data === null) throw new Error('请求失败（HTTP ' + res.status + '）')
			if (data.error) throw new Error(data.error)
			return data
		}

		function RestartIcon() {
			return React.createElement(
				'svg',
				{ viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
				React.createElement('path', {
					fill: 'currentColor',
					d: 'M8 2a6 6 0 1 0 5.66 8H12a4.5 4.5 0 1 1-1.2-4.66V7h1.9V2.5h-1.9v1.7A6 6 0 0 0 8 2Z',
				}),
			)
		}

		function RestartButton() {
			// idle | busy | failed | unsupported
			const [state, setState] = React.useState('idle')
			const [tip, setTip] = React.useState('重启 DSH（会中断正在运行的回合）')

			React.useEffect(() => {
				let alive = true
				call('/dsh-restart/status')
					.then((s) => {
						if (!alive) return
						if (s.supported === false) {
							setState('unsupported')
							setTip('当前环境不支持一键重启：' + (s.mode || 'unknown'))
						} else if (s.mode === 'desktop') {
							setTip('重启 DeepSeek Harness（会中断正在运行的回合）')
						} else {
							setTip('重启 DSH host（会中断正在运行的回合）')
						}
					})
					.catch(() => {
						/* host 半没挂上时保持默认提示 */
					})
				return () => {
					alive = false
				}
			}, [])

			async function onClick() {
				if (state === 'busy' || state === 'unsupported') return
				const ok = window.confirm('确定重启 DSH？正在运行的回合会被中断。')
				if (!ok) return
				setState('busy')
				setTip('正在重启…')
				try {
					await call('/dsh-restart/restart', { confirm: true })
					// 正常情况下随后进程会被结束，页面失联。
					setTip('已安排重启，正在等待应用重新启动…')
				} catch (error) {
					const message = String(error?.message ?? error)
					setState('failed')
					setTip('重启失败：' + message)
					setTimeout(() => {
						setState('idle')
						setTip('重启 DSH（会中断正在运行的回合）')
					}, 6000)
				}
			}

			const label = state === 'busy' ? '重启中…' : state === 'failed' ? '重启失败' : '重启'

			return React.createElement(
				'button',
				{
					type: 'button',
					className:
						'dshr-trigger' + (state === 'busy' ? ' dshr-busy' : '') + (state === 'failed' ? ' dshr-failed' : '') + (state === 'unsupported' ? ' dshr-off' : ''),
					title: tip,
					'aria-label': '重启 DSH',
					disabled: state === 'unsupported' || state === 'busy',
					onClick,
				},
				React.createElement(RestartIcon, null),
				React.createElement('span', { className: 'dshr-label' }, label),
			)
		}

		const STYLES = `
.dshr-trigger { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 8px;
  background: transparent !important; border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.3)) !important;
  color: var(--dsw-alias-label-secondary, #888) !important; font-size: 12px; cursor: pointer; }
.dshr-trigger:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)) !important;
  color: var(--dsw-alias-label-primary, #eee) !important; }
.dshr-trigger:disabled { opacity: .55; cursor: default; }
.dshr-busy svg { animation: dshr-spin .9s linear infinite; }
.dshr-failed { border-color: var(--dsw-alias-state-error-primary, #f85149) !important;
  color: var(--dsw-alias-state-error-primary, #f85149) !important; }
.dshr-off { display: none; }
@keyframes dshr-spin { to { transform: rotate(360deg); } }
`

		function apply(ctx) {
			ctx.effect(() => {
				const tag = document.createElement('style')
				tag.setAttribute('data-plugin', NS)
				tag.textContent = STYLES
				document.head.appendChild(tag)
				return () => {
					if (tag.parentNode !== null) tag.parentNode.removeChild(tag)
				}
			}, NS + ': styles')

			ctx.slots.inject('conversation.input.left', () => {
				return ctx.slots.register(
					{ name: 'conversation.input.left', id: 'dsh-restart', order: 95, label: () => '重启' },
					(props) => React.createElement(RestartButton, props),
				)
			})
		}

		module.exports = { name: NS, inject: ['slots'], apply }
		return module.exports
	},
})
