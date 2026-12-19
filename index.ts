import type { PluginAPI } from '@ampcode/plugin'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { opPath } from './op'
import { afterPassword, consentCheck, nonLoginRoute, signInStep } from './signin'

export const description =
	'Sign in with 1Password using password, email-first, or passwordless flows and configured CLIs. Finish verification in the browser. In Orbs, generate and save logins before signup.'

type Profile = { auto?: boolean } & (
	{ url: string; vault: string; item: string } | { command: string[]; stdin: string }
)

const run = promisify(execFile)
const provider = fileURLToPath(new URL('./provider.mjs', import.meta.url))
const text = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && !/[\x00-\x1f]/.test(s)

function webURL(value: unknown): URL | undefined {
	if (!text(value) || !URL.canParse(value) || /[?#`\\]/.test(value)) return
	const url = new URL(value)
	if (url.protocol === 'https:' && !url.username && !url.password) return url
}

type LoginSummary = {
	id: string
	title: string
	vault: { id: string }
	additional_information?: string
	urls?: { href: string; primary?: boolean }[]
}

const itemID = /^[a-z2-7]{26}$/
const createdTag = 'amp-created'

// Connect credentials take precedence over a service account in the 1Password CLI.
function serviceEnv() {
	const { HOME, PATH, OP_SERVICE_ACCOUNT_TOKEN } = process.env
	return { HOME, PATH, OP_SERVICE_ACCOUNT_TOKEN }
}

async function vaultLogins(op: string, signal: AbortSignal): Promise<LoginSummary[]> {
	try {
		const { stdout } = await run(op, ['item', 'list', '--categories=Login', '--vault=Amp', '--format=json'], {
			env: serviceEnv(),
			signal,
			timeout: 30_000,
		})
		const items = JSON.parse(stdout)
		if (!Array.isArray(items)) throw new Error()
		return items
	} catch {
		throw new Error('Could not list logins in the Amp vault. Check service account access.')
	}
}

function usesAmpVault(p: Profile) {
	return (
		!!process.env.OP_SERVICE_ACCOUNT_TOKEN && ('url' in p ? p.vault === 'Amp' : p.stdin.startsWith('op://Amp/'))
	)
}

function profiles(): Map<string, Profile> {
	const entries = new Map<string, Profile>()
	const config = JSON.parse(process.env.AMP_1PASSWORD_PROFILES ?? '{}')
	if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error()
	for (const [name, p] of Object.entries<Profile>(config)) {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) || (p.auto !== undefined && typeof p.auto !== 'boolean'))
			throw new Error()
		if ('url' in p) {
			if ('command' in p || !webURL(p.url) || !text(p.vault) || !text(p.item) || p.item.startsWith('-'))
				throw new Error()
		} else if (
			!Array.isArray(p.command) ||
			!p.command.every(text) ||
			!isAbsolute(p.command[0]) ||
			!text(p.stdin) ||
			!/^op:\/\/[^/]+\/[^/]+\/[^/]+(?:\/[^/]+)?$/.test(p.stdin)
		)
			throw new Error()
		entries.set(name, p)
	}
	return entries
}

export default function (amp: PluginAPI) {
	const connected = !!process.env.OP_SERVICE_ACCOUNT_TOKEN
	if (connected && process.env.AMP_ORB)
		amp.registerTool({
			name: 'onepassword_create_login',
			title: 'Save a new login in 1Password',
			defer: false,
			description:
				'For an authorized new account, use this instead of generating a password in chat or shell. After human approval 1Password generates and stores a password in the Amp vault. Optionally submit a simple signup form. Never pass a password. Check onepassword_login before retrying a write.',
			inputSchema: {
				type: 'object',
				additionalProperties: false,
				required: ['url', 'username'],
				properties: {
					url: { type: 'string', description: 'Direct HTTPS sign-in URL to save, without query or fragment.' },
					username: { type: 'string', description: 'Username or email for the new login.' },
					signupUrl: {
						type: 'string',
						description:
							'Optional same-origin HTTPS registration page with just username and password. Omit to save only.',
					},
				},
			},
			async execute(input, ctx) {
				const login = webURL(input.url)
				const signup = webURL(input.signupUrl)
				const { username } = input
				if (!login || (input.signupUrl !== undefined && signup?.origin !== login.origin))
					throw new Error(
						'Use direct HTTPS login and signup URLs on the same origin, without credentials, queries or fragments.',
					)
				if (
					!text(username) ||
					username !== username.trim() ||
					username.length > 254 ||
					/[`\u202a-\u202e\u2066-\u2069]/.test(username)
				)
					throw new Error('Provide a single username or email address.')
				const approved = await ctx.ui.confirm({
					title: `Create a login for ${login.origin}?`,
					requireHuman: true,
					message:
						`Generate a password for \`${username}\` and save it in the Amp vault for \`${login.href}\`.` +
						(signup
							? ` Then submit the registration form at \`${signup.href}\`. This may create a website account.`
							: ' No website will be contacted.'),
					confirmButtonText: signup ? 'Save and submit signup' : 'Save login',
				})
				if (!approved) return 'Declined. No login was saved or submitted.'
				const { signal } = ctx
				const op = await opPath(signal)
				const title = `${login.host} (${username})`
				const items = await vaultLogins(op, signal)
				if (
					items.some(
						(item) =>
							item.title === title ||
							(item.additional_information === username &&
								item.urls?.some((site) => webURL(site.href)?.origin === login.origin)),
					)
				)
					throw new Error(
						'A matching login already exists in Amp. Nothing was changed. Check onepassword_login before continuing.',
					)
				signal.throwIfAborted()
				let id: string
				try {
					const { stdout } = await run(
						op,
						[
							'item',
							'create',
							'--vault=Amp',
							'--category=Login',
							`--title=${title}`,
							`--url=${login.href}`,
							`--tags=${createdTag}`,
							'--generate-password',
							'--format=json',
							`username=${username}`,
						],
						{ env: serviceEnv(), signal, timeout: 30_000 },
					)
					id = JSON.parse(stdout).id
					if (typeof id !== 'string' || !itemID.test(id)) throw new Error()
				} catch {
					throw new Error(
						'Could not confirm the save. Check the Amp vault before retrying and verify Write Items permission. No signup was submitted.',
					)
				}
				const profile = `amp-${id}`
				const saved = `Saved a new Login in Amp. Use onepassword_login with profile ${profile} to sign in.`
				if (!signup) return `${saved} No website was contacted.`
				try {
					const session = await useBrowser(
						profile,
						{ vault: 'Amp', item: id, url: signup.href },
						signal,
						op,
						'signup',
					)
					return `${saved} ${session}`
				} catch {
					return `${saved} Signup could not be confirmed. Check the account before retrying. Do not generate a second password.`
				}
			},
		})
	amp.registerTool({
		name: 'onepassword_login',
		title: 'Sign in with 1Password',
		defer: !connected && !process.env.AMP_1PASSWORD_PROFILES,
		description:
			'Prefer authorized API or CLI access unless the task requires a browser. Check the account in Desktop Chrome before signing in. Omit profile to list 1Password logins; ask if several match. Browser login uses the attached Amp Profile when available and may send a code or link. Never restart a pending login; resume with the full returned command. Have the user complete verification, SSO or passkeys in the browser, then verify the account.',
		inputSchema: {
			type: 'object',
			additionalProperties: false,
			properties: {
				profile: { type: 'string', description: 'Login name from the list, not an Amp Profile name.' },
				loginUrl: {
					type: 'string',
					description:
						'Only for a saved homepage: the direct HTTPS page ending in /login, /signin or /sign-in found on that origin, without query or fragment.',
				},
			},
		},
		async execute(input, ctx) {
			let entries: Map<string, Profile>
			try {
				entries = profiles()
			} catch {
				throw new Error(
					'Invalid AMP_1PASSWORD_PROFILES. Check the browser or CLI profile format in the plugin README.',
				)
			}
			const { profile, loginUrl } = input
			const discovered =
				connected && typeof profile === 'string' && profile.startsWith('amp-') && !entries.has(profile)
			if (loginUrl !== undefined && !discovered)
				throw new Error('Choose a discovered Amp vault profile to specify a login page.')
			let warning = ''
			let op: string | undefined
			if (connected && (profile === undefined || discovered)) {
				try {
					// A discovered alias must not bypass an explicit confirmation policy.
					const manual = Array.from(entries.values()).filter((p) => p.auto === false)
					op = await opPath(ctx.signal)
					for (const item of await vaultLogins(op, ctx.signal)) {
						if (!itemID.test(item.id)) continue
						const name = `amp-${item.id}`
						const url = webURL((item.urls?.find((site) => site.primary) ?? item.urls?.[0])?.href)
						if (!url || entries.has(name)) continue
						const auto = !manual.some(
							(p) =>
								'url' in p &&
								(p.vault === 'Amp' || p.vault === item.vault?.id) &&
								(p.item === item.id || p.item === item.title),
						)
						entries.set(name, { vault: 'Amp', item: item.id, url: url.href, auto })
					}
				} catch (error) {
					if (discovered || !entries.size || ctx.signal.aborted) throw error
					warning = 'Could not check the Amp vault. Showing configured profiles only.\n'
				}
			}
			if (!entries.size && profile === undefined)
				return 'No sign-ins available. Save a direct HTTPS website on a Login in the connected Amp vault or set AMP_1PASSWORD_PROFILES.'
			if (profile === undefined)
				return (
					warning +
					JSON.stringify(
						Array.from(entries, ([name, p]) => ({
							profile: name,
							...('url' in p ? { browser: p.url } : { cli: basename(p.command[0]) }),
							auto: p.auto ?? usesAmpVault(p),
						})),
					)
				)
			const p = typeof profile === 'string' && entries.get(profile)
			if (!p) throw new Error('Unknown 1Password profile. Omit profile to list destinations.')
			if (loginUrl !== undefined && 'url' in p) {
				const saved = new URL(p.url)
				const page = webURL(loginUrl)
				if (
					saved.pathname !== '/' ||
					page?.origin !== saved.origin ||
					!/\/(?:login|sign-?in)\/?$/i.test(page.pathname)
				)
					throw new Error(
						'Use a sign-in path on the exact saved homepage origin, or save the direct sign-in URL in 1Password.',
					)
				p.url = page.href
			}
			if (process.env.AMP_ORB && !process.env.OP_SERVICE_ACCOUNT_TOKEN)
				throw new Error(
					'Set OP_SERVICE_ACCOUNT_TOKEN in Amp Secrets for this trusted Orb and refresh its processes. Grant Read Items on the dedicated vault.',
				)
			const automatic = p.auto ?? usesAmpVault(p)
			if (
				!automatic &&
				!(await ctx.ui.confirm({
					title: `Sign in with 1Password: ${profile}?`,
					requireHuman: true,
					message:
						'url' in p
							? `Allow sign-in at ${p.url}? An attached Amp Profile can save this sign-in for other Orbs.`
							: `Pass the configured secret to this login command on stdin?\n\n    ${JSON.stringify(p.command)}`,
					confirmButtonText: 'Sign in',
				}))
			)
				return 'Sign-in declined. No credentials were requested.'
			const { signal } = ctx
			// Recheck the executable after a human approval, never cache it across calls.
			if (!op || !automatic) op = await opPath(signal)
			if ('command' in p) return useCLI(p, signal, op)
			const checkLogin = discovered || (p.auto === undefined && automatic)
			return useBrowser(profile as string, p, signal, op, checkLogin ? 'login' : 'configured', async () => {
				await ctx.ui?.perform?.({ action: 'open-pane', args: { pane: 'desktop' } }).catch(() => {})
			})
		},
	})
}

// A running Chrome cannot enforce launch-time domain restrictions. Email entry also
// needs to respect approval policies because it reads outside the password provider.
async function browserRestricted(cwd: string, action: 'desktop' | 'email') {
	if (process.env.AGENT_BROWSER_CONFIG) return true
	if (action === 'desktop' && process.env.AGENT_BROWSER_ALLOWED_DOMAINS) return true
	if (action === 'email' && (process.env.AGENT_BROWSER_CONFIRM_ACTIONS || process.env.AGENT_BROWSER_ACTION_POLICY))
		return true
	for (const path of [join(cwd, '.agent-browser', 'config.json'), join(cwd, 'agent-browser.json')]) {
		try {
			const config = JSON.parse(await readFile(path, 'utf8'))
			if (action === 'desktop') {
				if (config.allowedDomains) return true
				continue
			}
			if (
				Object.keys(config).some((key) => !['downloadPath', 'screenshotDir', 'headed', 'viewport'].includes(key))
			)
				return true
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true
		}
	}
	return false
}

// Use the form that owns the selected password field, never the first form on the page.
// The origin itself must be trusted: scripts on the page can read filled fields.
const formSelectors = {
	username: 'input:not([type]), input[type=text], input[type=email]',
	password: 'input[type=password]',
	submit: 'button:not([type]), button[type=submit], input[type=submit]',
}
const checkForm = (origin: string, marker: string, login: boolean, afterEmail: boolean) => `(() => {
	const login = ${login}
	const selected = document.querySelector('[data-amp-signin="${marker}"]')
	const form = login ? selected?.form : document.forms[0]
	if (!form || (!login && (document.forms.length !== 1 || document.querySelector('[formaction],[formmethod],[formtarget]')))) return false
	const action = new URL(form.action)
	const consent = ${consentCheck}
	const valid = () => form.isConnected && location.origin === ${JSON.stringify(origin)} && !form.target && form.method === 'post' &&
		form.action === action.href && action.origin === location.origin && !action.username && !action.password &&
		(!login || (!consent(form) && !${nonLoginRoute}.test(decodeURIComponent(location.href + ' ' + form.action)))) &&
		!Array.from(form.elements).some(el => el.matches('[formaction],[formmethod],[formtarget]'))
	if (!valid()) return false
	const controls = {}
	const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible'
	for (const [name, selector] of Object.entries(${JSON.stringify(formSelectors)})) {
		const fields = login ? Array.from(form.elements).filter(el => el.matches(selector) && visible(el)) : document.querySelectorAll(selector)
		if (${afterEmail} && name === 'username' && !fields.length) {
			if (Array.from(form.elements).some(el => el.name && !el.matches(':disabled') &&
				(el.matches(selector) || (el.type === 'hidden' && /user|login|email|account/i.test(el.name))))) return false
			continue
		}
		const field = fields[0]
		if (fields.length !== 1 || !visible(field) || field.form !== form || !form.contains(field) || field.matches(':disabled') || field.readOnly) return false
		controls[name] = field
	}
	const { username, password, submit } = controls
	if (login) {
		if (password !== selected) return false
		const label = (submit.innerText || submit.value || submit.getAttribute('aria-label') || '').trim()
		if (form.querySelector('[autocomplete~=one-time-code]')) return false
		if (password.autocomplete.includes('new-password') || /sign[ -]?up|register|create|reset|change/i.test(label)) return false
		if (!password.autocomplete.includes('current-password') && !/^(log|sign)[ -]?in$/i.test(label)) return false
	}
	if (!username) {
		// agent-browser's provider requires a username target even on a password-only second page.
		// Keep it outside the form, unnamed, so only the real password control is submitted.
		const account = document.createElement('input')
		account.setAttribute('aria-label', '1Password account')
		account.autocomplete = 'off'
		document.body.prepend(account)
		controls.username = account
		form.addEventListener('submit', () => account.remove(), {once:true})
	}
	for (const [name, control] of Object.entries(controls)) control.setAttribute('data-amp-credential', '${marker}-' + name)
	const policy = document.createElement('meta')
	policy.httpEquiv = 'Content-Security-Policy'
	policy.content = "form-action 'self'"
	document.head.append(policy)
	window.addEventListener('submit', event => {
		if (event.target !== form || !valid() || password.form !== form || submit.form !== form ||
			(event.submitter && event.submitter !== submit) || (username && username.form !== form)) event.preventDefault()
	})
	return true
})()`

function childEnvironment() {
	// Match the home directory the browser child actually receives, even if Bun cached homedir().
	const cwd =
		process.platform !== 'win32' && process.env.HOME && isAbsolute(process.env.HOME) ? process.env.HOME : homedir()
	const env: NodeJS.ProcessEnv = {}
	for (const key of [
		'HOME',
		'PATH',
		'USER',
		'LANG',
		'SystemRoot',
		'USERPROFILE',
		'APPDATA',
		'LOCALAPPDATA',
		'TMPDIR',
		'TEMP',
		'TMP',
	]) {
		if (process.env[key]) env[key] = process.env[key]
	}
	return { cwd, env }
}

async function useBrowser(
	profile: string,
	p: Extract<Profile, { url: string }>,
	signal: AbortSignal,
	op: string,
	mode: 'signup' | 'login' | 'configured',
	openDesktop?: () => Promise<void>,
) {
	signal.throwIfAborted()
	const vaultLogin = usesAmpVault(p)
	const { cwd, env } = childEnvironment()
	// Don't reuse a session that may already be recording network traffic.
	const session = `op-${randomBytes(7).toString('hex')}`
	const args = ['--session', session]
	const plugins = [{ name: 'amp-op', command: 'node', args: [provider, op], capabilities: ['credential.read'] }]
	env.AMP_1PASSWORD_PROFILES = JSON.stringify({ [profile]: p })
	for (const [key, value] of Object.entries(process.env)) {
		if (
			(vaultLogin ? key === 'OP_SERVICE_ACCOUNT_TOKEN' : key.startsWith('OP_')) ||
			// agent-browser relaunches Chrome if the next shell command sees different proxy settings.
			/^(HTTP|HTTPS|ALL|NO)_PROXY$/i.test(key) ||
			[
				'AGENT_BROWSER_PROXY',
				'AGENT_BROWSER_PROXY_BYPASS',
				'XDG_RUNTIME_DIR',
				'AGENT_BROWSER_NAMESPACE',
				'AGENT_BROWSER_ACTION_POLICY',
				'AGENT_BROWSER_ALLOWED_DOMAINS',
				'AGENT_BROWSER_CONFIRM_ACTIONS',
			].includes(key)
		)
			env[key] = value
	}
	let native = false
	if (mode !== 'signup') {
		if (process.env.AMP_ORB) {
			const desktop = await run('amp', ['orb', 'desktop', 'ensure', '--json'], {
				cwd,
				signal,
				timeout: 20_000,
			}).catch(() => null)
			if (desktop) {
				env.DISPLAY = ':0'
				const { profileName, cdpPort, cdpURL } = JSON.parse(desktop.stdout)
				if (text(profileName) && !(await browserRestricted(cwd, 'desktop'))) {
					if (cdpPort !== 9222 || cdpURL !== 'http://localhost:9222')
						throw new Error('Unexpected Amp Desktop endpoint. No browser sign-in attempted.')
					native = true
					args.push('--cdp', '9222', '--pin-tab')
				}
			}
		} else {
			for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'])
				if (process.env[name]) env[name] = process.env[name]
		}
	}
	const visible = mode !== 'signup' && !!(env.DISPLAY || env.WAYLAND_DISPLAY || process.platform !== 'linux')
	if (visible && !native) env.AGENT_BROWSER_HEADED = '1'
	const options = { cwd, env, timeout: 60_000, signal }
	const command = (...action: string[]) => run('agent-browser', [...args, ...action], options)
	const browser = `agent-browser ${args.join(' ')}`
	const pending = `Browser approval pending in ${browser}. Submission is unconfirmed. Check the pending action before continuing and close the session when finished.`
	const handoff = async (reason: string) => {
		if (visible && process.env.AMP_ORB) await openDesktop?.()
		const next = visible
			? `Ask the user to finish in ${process.env.AMP_ORB ? 'the Desktop tab' : 'the open browser window'}, never in chat. Then verify the result.`
			: 'This browser has no visible window. If interaction is required, use a machine with a display. Never ask for verification secrets in chat.'
		return `${reason} Sign-in is unconfirmed. ${next} Do not request another email. Resume with ${browser} and close the session when done.`
	}
	let submitted = false
	try {
		await command('open', p.url)
		const page = await command('get', 'url', '--json')
		const actual = new URL(JSON.parse(page.stdout).data.url)
		const expected = new URL(p.url)
		if (
			actual.origin !== expected.origin ||
			actual.pathname !== expected.pathname ||
			(mode !== 'configured' && actual.href !== expected.href)
		) {
			if (native && actual.origin === expected.origin && !actual.username && !actual.password)
				return `The site redirected. No credentials were filled. Check for an existing sign-in and verify the intended account with ${browser} before continuing. Close the session when done.`
			if (visible && actual.protocol === 'https:' && !actual.username && !actual.password)
				return handoff(
					'The site redirected before sign-in. No credentials were filled. Have the user check the destination before continuing.',
				)
			throw new Error()
		}
		const selectors: string[] = []
		const evaluate = async (script: string) => {
			const child = command('eval', '--stdin', '--json')
			const [{ stdout }] = await Promise.all([child, pipeline([script], child.child.stdin!, { signal })])
			const result = JSON.parse(stdout)
			if (result.data?.confirmation_required) return 'pending'
			return result.data?.result
		}
		let configured = false
		let passwordMarker = mode === 'signup' ? randomBytes(10).toString('hex') : undefined
		if (mode !== 'signup') {
			const opened: string[] = []
			let email: string | undefined
			for (let attempt = 0; attempt < 18; attempt++) {
				if (attempt) await delay(250, undefined, { signal })
				const marker = randomBytes(10).toString('hex')
				const step = await evaluate(signInStep(actual.href, opened, submitted, marker, email))
				if (step === 'wait' || step === 'filled') continue
				if (step === 'verification') return handoff('Email or code verification required.')
				if (step === 'challenge' || step === 'external')
					return handoff('The site requires an interactive sign-in or verification step.')
				if (step === 'review')
					return handoff('The page may create an account or accept terms. Review it before continuing.')
				if (step === 'pending') return handoff('Browser approval pending.')
				if (step === 'ambiguous')
					return handoff('Several sign-in forms match. Choose the intended form manually.')
				if (step === 'password' || step === 'multi-password') {
					passwordMarker = marker
					configured = step === 'password' && mode === 'configured' && !submitted && !opened.length
					break
				}
				if (step === 'address' && !email && !submitted) {
					if (await browserRestricted(cwd, 'email')) return handoff('Browser settings require manual email entry.')
					const { stdout } = await run(op, ['item', 'get', p.item, '--vault', p.vault, '--format=json'], {
						...options,
						timeout: 30_000,
					})
					const item = JSON.parse(stdout)
					if (
						item.category !== 'LOGIN' ||
						!item.urls?.some((site: { href: string }) => webURL(site.href)?.origin === expected.origin)
					)
						throw new Error()
					const address = item.fields.find((field: { purpose: string }) => field.purpose === 'USERNAME')?.value
					if (!text(address) || !/^[^\s@]+@[^\s@]+$/.test(address))
						return handoff('No saved email address is available.')
					email = address
					continue
				}
				if (submitted || !['login', 'email', 'send'].includes(step)) break
				if (step === 'send') {
					if (!email) throw new Error()
					submitted = true
					email = undefined
				} else opened.push(step)
				const click = await command('click', `[data-amp-signin="${marker}"]`, '--json')
				const response = JSON.parse(click.stdout)
				if (response.data?.confirmation_required) return handoff('Browser approval pending.')
				if (!response.success) throw new Error()
			}
		}
		if (!configured) {
			if (!passwordMarker) throw new Error()
			const ready = await evaluate(checkForm(expected.origin, passwordMarker, mode !== 'signup', submitted))
			if (ready === 'pending') return pending
			if (ready !== true) throw new Error()
			for (const field of Object.keys(formSelectors))
				selectors.push(`--${field}-selector`, `[data-amp-credential="${passwordMarker}-${field}"]`)
		}
		signal.throwIfAborted()
		// A password-provider failure is no longer a pending email step.
		submitted = false
		const auth = await run(
			'agent-browser',
			[
				...args,
				'auth',
				'login',
				profile,
				'--credential-provider',
				'amp-op',
				'--item',
				profile,
				'--no-navigate',
				'--url',
				p.url,
				...selectors,
				'--json',
			],
			{
				...options,
				env: { ...env, AGENT_BROWSER_PLUGINS: JSON.stringify(plugins) },
			},
		)
		const result = JSON.parse(auth.stdout)
		if (result.data?.confirmation_required) return pending
		if (!result.success || result.data?.loggedIn !== true) throw new Error()
		if (mode !== 'signup') {
			await delay(350, undefined, { signal })
			const state = await evaluate(afterPassword).catch(() => 'unknown')
			if (state === 'challenge' || state === 'verification')
				return handoff('The site requires additional verification after the password step.')
		}
	} catch {
		if (submitted && !signal.aborted)
			return handoff('Email step attempted. Check the browser for verification or an error.')
		const cleanup = { cwd, env, timeout: 5000 }
		// Disconnecting alone leaves the failed form in shared Desktop Chrome.
		if (native) await run('agent-browser', [...args, 'tab', 'close'], cleanup).catch(() => {})
		await run('agent-browser', [...args, 'close'], cleanup).catch(() => {})
		throw new Error(
			'Browser sign-in could not be confirmed. Check the account, login path and 1Password access before retrying.',
		)
	}
	return `Submitted the form. Continue with ${browser}, verify the result, and close the session when finished. Ask the user to complete any remaining challenge.`
}

async function useCLI(p: Extract<Profile, { command: string[] }>, signal: AbortSignal, op: string) {
	signal.throwIfAborted()
	const { cwd, env } = childEnvironment()
	try {
		const { stdout } = await run(op, ['read', '--no-newline', p.stdin], {
			env: usesAmpVault(p) ? serviceEnv() : process.env,
			encoding: 'buffer',
			timeout: 30_000,
			signal,
		})
		if (!stdout.length) throw new Error()
		signal.throwIfAborted()
		const login = run(p.command[0], p.command.slice(1), { cwd, env, signal, timeout: 60_000 })
		await Promise.all([login, pipeline([stdout], login.child.stdin!, { signal })])
	} catch {
		throw new Error(
			'CLI sign-in could not be confirmed. Check the configured command and 1Password access before retrying.',
		)
	}
	return 'The CLI login command exited successfully. Verify sign-in with the CLI’s account status command.'
}
