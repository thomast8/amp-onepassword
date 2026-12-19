import type { PluginToolContext, PluginToolDefinition } from '@ampcode/plugin'
import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

// Opt-in on Linux: bun run integration.ts. No real Amp Desktop or vault is used.
const agent = Bun.which('agent-browser')
const chrome = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
	.map((name) => Bun.which(name))
	.find(Boolean)
assert.ok(process.platform === 'linux' && agent && chrome && Bun.which('node') && Bun.which('openssl') && Bun.which('certutil'),
	'Install agent-browser, Chrome or Chromium, Node.js, OpenSSL, and certutil on Linux before running this test.')

const home = mkdtempSync(join(tmpdir(), 'op-it-'))
const file = (name: string) => join(home, name)
const put = (name: string, text: string, mode = 0o600) => writeFileSync(file(name), text, { mode })
const lines = (name: string) => existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim().split('\n') : []
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"
const run = promisify(execFile)
const options = { cwd: home, encoding: 'utf8', timeout: 20_000 } as const
const runBrowser = async (bin: string, args: string[]) => (await run(bin, args, options)).stdout.trim()

const path = process.env.PATH
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, {
	PATH: `${home}:${path}`,
	HOME: home,
	TMPDIR: home,
	// All browser commands run from the temporary home. Keep Unix socket paths short.
	AGENT_BROWSER_SOCKET_DIR: 'sockets',
	AGENT_BROWSER_NAMESPACE: `it-${randomUUID().slice(0, 8)}`,
	AGENT_BROWSER_DEFAULT_TIMEOUT: '5000',
	AMP_ORB: '1',
	OP_SERVICE_ACCOUNT_TOKEN: 'integration-fixture-only',
})

const user = 'browser-fixture@example.test'
const pass = 'synthetic-form-value'
const cookie = `fixture=${randomUUID()}`
const id = 'a'.repeat(26)
let posts = 0
let accepted = 0
let stopSite: (() => void) | undefined
let desktop: { kill(signal?: number | NodeJS.Signals): void; exited: Promise<number>; exitCode: number | null } | undefined
let seedArgs: string[] | undefined

try {
	await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key.pem', '-out', 'cert.pem'], options)
	const ca = readFileSync(file('cert.pem'), 'utf8')
	const spki = createHash('sha256')
		.update(new X509Certificate(ca).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
	const loopback = '--host-resolver-rules=MAP * 127.0.0.1'
	// Attached Chrome cannot accept agent-browser's --ca-cert. Trust only the fixture key there.
	const chromeFlags = ['--disable-background-networking', '--disable-sync', '--no-first-run', '--no-proxy-server', loopback,
		`--ignore-certificate-errors-spki-list=${spki}`]
	if (process.getuid?.() === 0) chromeFlags.push('--no-sandbox')
	const html = (text: string, status = 200) =>
		new Response(text, { status, headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' } })
	const site = Bun.serve({
		hostname: '127.0.0.1', port: 0, tls: { cert: ca, key: Bun.file(file('key.pem')) },
		async fetch(req) {
			const { pathname } = new URL(req.url)
			const signedIn = req.headers.get('cookie')?.split('; ').includes(cookie)
			if (pathname === '/login' && req.method === 'POST') {
				posts++
				const form = await req.formData()
				if (form.get('user') !== user || form.get('pass') !== pass) return html('Rejected', 403)
				accepted++
				return new Response(null, { status: 303, headers: {
					Location: '/account', 'Set-Cookie': `${cookie}; Secure; HttpOnly; Path=/`,
				} })
			}
			if (pathname === '/account') {
				return signedIn ? html(`<title>Fixture account</title><p id="account">${user}</p>`) : html('Denied', 401)
			}
			if (pathname === '/login') {
				if (signedIn) return Response.redirect(new URL('/account', req.url))
				return html(`<title>Sign in</title><form method="post">
					<input name="user" autocomplete="username">
					<input name="pass" type="password" autocomplete="current-password">
					<button type="submit">Sign in</button></form>`)
			}
			return new Response(null, { status: 404 })
		},
	})
	stopSite = () => { site.stop(true) }
	const origin = `https://127.0.0.1:${site.port}`
	const loginUrl = `${origin}/login`
	const accountUrl = `${origin}/account`
	const summary = { id, title: 'Fixture login', vault: { id: 'fixture-vault' }, urls: [{ href: loginUrl }] }
	put('items.json', JSON.stringify([summary]))
	put('item.json', JSON.stringify({ ...summary, category: 'LOGIN', fields: [
		{ purpose: 'USERNAME', value: user }, { purpose: 'PASSWORD', value: pass },
	] }))
	put('op', `#!/bin/sh
[ "$OP_SERVICE_ACCOUNT_TOKEN" = integration-fixture-only ] || exit 1
case "$*" in
  'item list --categories=Login --vault=Amp --format=json') echo list >> "$HOME/op.log"; exec cat "$HOME/items.json" ;;
  'item get ${id} --vault Amp --format=json --reveal') echo get >> "$HOME/op.log"; exec cat "$HOME/item.json" ;;
  *) exit 1 ;;
esac
`, 0o700)
	put('amp', `#!/bin/sh
[ "$*" = 'orb desktop ensure --json' ] || exit 1
echo desktop >> "$HOME/amp.log"
exec cat "$HOME/desktop.json"
`, 0o700)
	put('desktop.json', JSON.stringify({ profileName: null }))
	// Only substitute the plugin's expected Desktop flags. No command may connect to real port 9222.
	put('agent-browser', `#!/bin/sh
export AGENT_BROWSER_SOCKET_DIR=sockets
export AGENT_BROWSER_DEFAULT_TIMEOUT=5000
[ "$1" = --session ] || exit 1
session="$2"
shift 2
case "$session" in op-*) ;; *) exit 1 ;; esac
pinned=false
if [ "$1" = --cdp ]; then
  [ "$2" = 9222 ] && [ "$3" = --pin-tab ] && [ -s "$HOME/cdp-port" ] || exit 1
  shift 3
  pinned=true
fi
for arg do
  case "$arg" in --cdp*|--auto-connect*|connect) exit 1 ;; esac
done
if "$pinned"; then
  read -r port < "$HOME/cdp-port"
  printf '%s pinned\\n' "$session" >> "$HOME/sessions"
  set -- --cdp "http://127.0.0.1:$port" --pin-tab "$@"
else
  printf '%s isolated\\n' "$session" >> "$HOME/sessions"
  unset DISPLAY AGENT_BROWSER_HEADED
  set -- --executable-path ${quote(chrome)} --ca-cert "$HOME/cert.pem" --args ${quote(loopback)} "$@"
fi
exec ${quote(agent)} --session "$session" "$@" 2>> "$HOME/browser-errors"
`, 0o700)

	mock.module('./op', () => ({ opPath: async () => file('op') }))
	const { default: plugin } = await import('./index')
	let login: PluginToolDefinition | undefined
	plugin({ registerTool(tool) { if (tool.name === 'onepassword_login') login = tool } } as Parameters<typeof plugin>[0])
	assert.ok(login, 'onepassword_login must be registered')
	const signIn = async () => {
		const result = await login!.execute({ profile: `amp-${id}` }, { signal: AbortSignal.timeout(45_000) } as PluginToolContext)
		assert.ok(typeof result === 'string', 'onepassword_login must return a text handoff')
		return result
	}
	const browser = (args: string[], ...action: string[]) => runBrowser(file('agent-browser'), [...args, ...action])
	const handoff = (result: string, pinned = false) => {
		assert.ok(!result.includes(pass), 'The handoff must not expose the fixture password')
		const command = result.match(/agent-browser --session (op-[a-f0-9]+)( --cdp 9222 --pin-tab)?(?=[,. ])/)
		assert.ok(command, `Missing browser handoff: ${result}`)
		assert.equal(Boolean(command[2]), pinned)
		return ['--session', command[1], ...(pinned ? ['--cdp', '9222', '--pin-tab'] : [])]
	}
	const verifyAccount = async (args: string[]) => {
		assert.equal(await browser(args, 'get', 'url'), accountUrl)
		assert.equal(await browser(args, 'get', 'text', '#account'), user)
	}

	const result = await signIn()
	assert.match(result, /Submitted the form/)
	const isolated = handoff(result)
	await verifyAccount(isolated)
	assert.deepEqual([posts, accepted], [1, 1])
	assert.deepEqual(lines('op.log'), ['list', 'get'])
	await browser(isolated, 'reload')
	await verifyAccount(isolated)
	assert.deepEqual([posts, accepted], [1, 1])
	assert.equal((await fetch(accountUrl, { tls: { ca }, signal: AbortSignal.timeout(5_000) })).status, 401)
	console.log('PASS no Profile: one credential fetch and accepted POST; reload stayed signed in; clean client denied')

	const profileDir = file('chrome-profile')
	desktop = Bun.spawn([chrome, ...chromeFlags, '--headless', `--user-data-dir=${profileDir}`,
		'--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', 'about:blank'],
		{ cwd: home, stdout: 'ignore', stderr: 'ignore' })
	const portFile = join(profileDir, 'DevToolsActivePort')
	for (let i = 0; i < 100 && !existsSync(portFile) && desktop.exitCode === null; i++) await delay(100)
	assert.ok(existsSync(portFile), 'Disposable Chrome did not start its DevTools endpoint')
	const port = Number(readFileSync(portFile, 'utf8').split('\n')[0])
	assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 9222)
	const cdp = `http://127.0.0.1:${port}`
	const pages = async () => {
		const response = await fetch(`${cdp}/json/list`, { signal: AbortSignal.timeout(5_000) })
		assert.ok(response.ok)
		const targets = await response.json() as { type: string; id: string; url: string; title: string }[]
		return targets.filter((tab) => tab.type === 'page').map(({ id, url, title }) => ({ id, url, title }))
	}
	// Set up an existing session by signing into the fixture in Chrome's original tab.
	seedArgs = ['--session', 'seed', '--cdp', cdp]
	const seed = (...action: string[]) => runBrowser(agent, [...seedArgs!, ...action])
	await seed('open', loginUrl)
	const original = (await pages()).find((tab) => tab.url === loginUrl)
	assert.ok(original)
	await seed('fill', 'input[name=user]', user)
	await seed('fill', 'input[name=pass]', pass)
	await seed('click', 'button[type=submit]')
	await seed('wait', '#account')
	assert.equal(await seed('get', 'text', '#account'), user)
	await seed('open', `${accountUrl}#original`)
	await seed('close')
	seedArgs = undefined
	const before = await pages()
	assert.deepEqual(before, [{ ...original, url: `${accountUrl}#original`, title: 'Fixture account' }])
	assert.deepEqual([posts, accepted], [2, 2])

	put('cdp-port', `${port}\n`)
	put('desktop.json', JSON.stringify({ profileName: 'Fixture', cdpPort: 9222, cdpURL: 'http://localhost:9222' }))
	const reused = await signIn()
	assert.match(reused, /The site redirected\. No credentials were filled/)
	await verifyAccount(handoff(reused, true))
	const after = await pages()
	assert.equal(after.length, 2)
	assert.deepEqual(after.find((tab) => tab.id === original.id), before[0])
	assert.equal(after.find((tab) => tab.id !== original.id)?.url, accountUrl)
	assert.deepEqual(lines('op.log'), ['list', 'get', 'list'])
	assert.deepEqual(lines('amp.log'), ['desktop', 'desktop'])
	assert.deepEqual([posts, accepted], [2, 2])
	console.log('PASS simulated Profile: new pinned tab reused the intended account, no credential fetch or POST, original tab unchanged')
} catch (error) {
	for (const line of lines('browser-errors')) console.error(line)
	throw error
} finally {
	try {
		const closes = [...new Set(lines('sessions'))].map((entry) => {
			const [session, mode] = entry.split(' ')
			const args = ['--session', session, ...(mode === 'pinned' ? ['--cdp', '9222', '--pin-tab'] : [])]
			return runBrowser(file('agent-browser'), [...args, 'close'])
		})
		if (seedArgs) closes.push(runBrowser(agent, [...seedArgs, 'close']))
		for (const close of await Promise.allSettled(closes)) {
			if (close.status === 'fulfilled') continue
			console.error('Could not close fixture browser session:', close.reason)
			process.exitCode = 1
		}
	} finally {
		if (desktop && desktop.exitCode === null) {
			desktop.kill()
			await Promise.race([desktop.exited, delay(2_000, undefined, { ref: false })])
			if (desktop.exitCode === null) desktop.kill('SIGKILL')
			await desktop.exited
		}
		stopSite?.()
		rmSync(home, { recursive: true, force: true, maxRetries: 3 })
	}
}
