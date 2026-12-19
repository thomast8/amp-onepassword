import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'onepassword-create-'))
const input = { url: 'https://example.test/login', username: 'alice@example.test' }
const signupUrl = 'https://example.test/signup'
const id = 'a'.repeat(26)
const profile = `amp-${id}`
const canary = 'fake-canary'
const env = {
	HOME: dir,
	PATH: dir,
	AMP_ORB: '1',
	OP_SERVICE_ACCOUNT_TOKEN: 'dummy',
	OP_CONNECT_HOST: 'https://unused.test',
	AMP_1PASSWORD_PROFILES: '{}',
	HTTPS_PROXY: 'http://proxy.example.test:3128',
	NO_PROXY: 'localhost,127.0.0.1',
}
const original = Object.entries(env).map(([key]) => [key, process.env[key]] as const)
const fetch = globalThis.fetch
const op = join(dir, 'op')
const fixture = (name: string, value = '') => writeFileSync(join(dir, name), value)

afterAll(() => {
	for (const [key, value] of original) {
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
	globalThis.fetch = fetch
	rmSync(dir, { recursive: true, force: true })
})

writeFileSync(
	op,
	`#!/bin/sh
[ -z "$OP_CONNECT_HOST" ] && [ "$OP_SERVICE_ACCOUNT_TOKEN" = dummy ] || exit 1
printf 'op %s\n' "$*" >> "$HOME/calls"
case "$1 $2" in
  'item list') read -r items < "$HOME/items"; printf '%s\n' "$items" ;;
  'item get') read -r item < "$HOME/item"; printf '%s\n' "$item" ;;
  'item create')
    if [ -f "$HOME/fail" ]; then echo '${canary}-stdout'; echo '${canary}-stderr' >&2; exit 1; fi
    echo '${JSON.stringify({ id, fields: [{ purpose: 'PASSWORD', value: canary }] })}' ;;
  *) exit 1 ;;
esac
`,
	{ mode: 0o700 },
)
writeFileSync(
	join(dir, 'amp'),
	'#!/bin/sh\n[ "$*" = "orb desktop ensure --json" ] || exit 1\nprintf "desktop\\n" >> "$HOME/calls"\n/bin/cat "$HOME/desktop"\n',
	{ mode: 0o700 },
)
writeFileSync(
	join(dir, 'agent-browser'),
	`#!/bin/sh
[ -z "$OP_CONNECT_HOST" ] && [ "$OP_SERVICE_ACCOUNT_TOKEN" = dummy ] || exit 1
printf '%s\n' "$*" >> "$HOME/browser-args"
shift 2
if [ "$1" = --cdp ]; then shift 2; fi
if [ "$1" = --pin-tab ]; then shift; fi
printf 'browser %s %s\n' "$1" "$2" >> "$HOME/calls"
case "$1" in
  open)
    printf '%s\n' "$2" > "$HOME/page"
    printf '%s\n%s' "$HTTPS_PROXY" "$NO_PROXY" > "$HOME/browser-proxy" ;;
  get) read -r page < "$HOME/page"; printf '{"data":{"url":"%s"}}\n' "$page" ;;
  eval)
    /bin/cat >/dev/null
    read -r steps < "$HOME/steps"
    printf '{"data":{"result":%s}}\n' "\${steps%% *}"
    printf '%s\n' "\${steps#* }" > "$HOME/steps" ;;
  click) echo '{"success":true}' ;;
  auth) read -r page < "$HOME/page"
    if [ -f "$HOME/pending" ]; then echo '{"success":true,"data":{"confirmation_required":true}}'; exit 0; fi
    if [ "$page" = '${signupUrl}' ] || [ -f "$HOME/fail" ]; then echo '${canary}-browser' >&2; exit 1; fi
    echo '{"success":true,"data":{"loggedIn":true}}' ;;
  tab|close) ;;
  *) exit 1 ;;
esac
`,
	{ mode: 0o700 },
)

Object.assign(process.env, env)
const blockedFetch = mock(async () => {
	throw new Error('Unexpected network request')
})
globalThis.fetch = blockedFetch as typeof fetch
mock.module('./op', () => ({ opPath: async () => op }))
const { default: plugin } = await import('./index')
const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean)
const creates = () => calls().filter((call) => call.startsWith('op item create '))
const browserCalls = () => calls().filter((call) => call.startsWith('browser '))
const browserArgs = () => readFileSync(join(dir, 'browser-args'), 'utf8').trim().split('\n').filter(Boolean)
const list = (items: unknown[]) => fixture('items', `${JSON.stringify(items)}\n`)
const steps = (...values: (boolean | string)[]) =>
	fixture('steps', values.map((value) => JSON.stringify(value)).join(' ') + '\n')

beforeEach(() => {
	Object.assign(process.env, env)
	fixture('calls')
	fixture('browser-args')
	fixture('desktop', JSON.stringify({ profileName: null }))
	steps('password', true, 'unknown')
	list([])
	rmSync(join(dir, 'fail'), { force: true })
	rmSync(join(dir, 'pending'), { force: true })
})

function tools() {
	const registered: Record<string, any> = {}
	plugin({
		registerTool: (tool: any) => {
			registered[tool.name] = tool
		},
	} as any)
	return registered
}

function context(approved = true) {
	const confirm = mock(async (_request: { requireHuman?: boolean }) => {
		expect(creates()).toHaveLength(0)
		expect(browserCalls()).toHaveLength(0)
		return approved
	})
	return { signal: new AbortController().signal, ui: { confirm } }
}

test('saves a generated login in Amp only after human approval, without signing up', async () => {
	const create = tools().onepassword_create_login
	expect(create.inputSchema.properties.password).toBeUndefined()
	expect(create.inputSchema.additionalProperties).toBe(false)
	const denied = context(false)
	await create.execute(input, denied)
	expect(denied.ui.confirm.mock.calls.map(([request]) => request.requireHuman)).toEqual([true])
	expect(calls()).toEqual([])
	const approved = context()
	const result = await create.execute(input, approved)
	expect(approved.ui.confirm.mock.calls.map(([request]) => request.requireHuman)).toEqual([true])
	expect(creates()).toHaveLength(1)
	expect(creates()[0]).toContain('--vault=Amp')
	expect(creates()[0]).toContain('--generate-password')
	expect(creates()[0]).toContain('--tags=amp-created')
	expect(creates()[0]).toContain(input.url)
	expect(creates()[0]).toContain(input.username)
	expect(browserCalls()).toEqual([])
	expect(blockedFetch).not.toHaveBeenCalled()
	expect(result).toContain(profile)
	expect(result).not.toContain(canary)
})

test('does not register creation without both an Orb and a service account', () => {
	for (const key of ['AMP_ORB', 'OP_SERVICE_ACCOUNT_TOKEN'] as const) {
		delete process.env[key]
		expect(tools().onepassword_create_login).toBeUndefined()
		process.env[key] = env[key]
	}
})

test('rejects unsafe destinations before approval or CLI access', async () => {
	const ctx = context()
	for (const invalid of [
		{ url: 'http://example.test/login' },
		{ url: 'https://user:pass@example.test/login' },
		{ signupUrl: 'http://example.test/signup' },
		{ signupUrl: 'https://user:pass@example.test/signup' },
		{ signupUrl: '/signup' },
		{ signupUrl: 'https://other.example.test/signup' },
		{ signupUrl: 'https://example.test:8443/signup' },
	]) {
		await expect(tools().onepassword_create_login.execute({ ...input, ...invalid }, ctx)).rejects.toThrow()
	}
	expect(ctx.ui.confirm).not.toHaveBeenCalled()
	expect(calls()).toEqual([])
})

test('does not expose op stdout or stderr when a save fails', async () => {
	fixture('fail')
	const error = await tools()
		.onepassword_create_login.execute(input, context())
		.catch((error: Error) => error)
	expect(error).toBeInstanceOf(Error)
	expect(creates()).toHaveLength(1)
	expect(`${error.stack} ${JSON.stringify(error)} ${error.cause}`).not.toContain(canary)
})

test('keeps the saved reference when browser submission fails', async () => {
	steps(true)
	const result = await tools().onepassword_create_login.execute({ ...input, signupUrl }, context())
	expect(creates()).toHaveLength(1)
	expect(calls().indexOf(creates()[0])).toBeLessThan(calls().indexOf(`browser open ${signupUrl}`))
	expect(browserCalls()).toContain('browser auth login')
	expect(result).toContain(profile)
	expect(result).toMatch(/signup.*not be confirmed/i)
	expect(result).not.toContain(canary)
})

test('reports pending browser approval without claiming signup was submitted', async () => {
	fixture('pending')
	steps(true)
	const result = await tools().onepassword_create_login.execute({ ...input, signupUrl }, context())
	expect(result).toContain(profile)
	expect(result).toMatch(/approval pending/i)
	expect(result).not.toMatch(/submitted/i)
})

test('keeps configured sign-ins available if the vault cannot be listed', async () => {
	fixture('items', 'invalid response')
	process.env.AMP_1PASSWORD_PROFILES = JSON.stringify({
		staging: { url: input.url, vault: 'Amp', item: 'Website' },
	})
	const result = await tools().onepassword_login.execute({}, context())
	expect(result).toContain('staging')
	expect(result).toMatch(/could not check/i)
})

test('refuses an existing login for the same username and origin, even with a different title and path', async () => {
	list([
		{
			title: 'Existing login',
			additional_information: input.username,
			urls: [{ href: 'https://example.test/old' }],
		},
	])
	await expect(tools().onepassword_create_login.execute(input, context())).rejects.toThrow(/already exists/i)
	expect(creates()).toEqual([])
})

const vaultItems = [
	['tagged', { id, tags: ['amp-created'], urls: [{ href: input.url }] }],
	['untagged', { id, urls: [{ href: input.url }] }],
] as const

test.each(vaultItems)('discovers a %s Amp vault login with auto enabled', async (_label, item) => {
	list([item])
	const ctx = context(false)
	expect(JSON.parse(await tools().onepassword_login.execute({}, ctx))).toEqual([
		{ profile, browser: input.url, auto: true },
	])
	expect(ctx.ui.confirm).not.toHaveBeenCalled()
	expect(browserCalls()).toEqual([])
})

test.each(vaultItems)('uses a %s Amp vault login without approval', async (_label, item) => {
	list([item])
	const login = tools().onepassword_login
	const ctx = context(false)
	await login.execute({ profile }, ctx)
	expect(ctx.ui.confirm).not.toHaveBeenCalled()
	expect(browserCalls()).toContain(`browser open ${input.url}`)
	expect(browserCalls()).toContain('browser auth login')
	expect(creates()).toEqual([])
})

test.each(['submission', 'verification'])('uses the selected Amp Profile for login and %s', async (outcome) => {
	fixture('desktop', JSON.stringify({ profileName: 'Test', cdpPort: 9222, cdpURL: 'http://localhost:9222' }))
	list([{ id, urls: [{ href: input.url }] }])
	if (outcome === 'verification') {
		fixture(
			'item',
			JSON.stringify({
				category: 'LOGIN',
				urls: [{ href: input.url }],
				fields: [{ purpose: 'USERNAME', value: input.username }],
			}) + '\n',
		)
		steps('address', 'filled', 'send', 'password', true, 'verification')
	}
	const result = await tools().onepassword_login.execute({ profile }, context())
	const session = browserArgs()[0]?.match(/^--session (op-[a-f0-9]+) /)?.[1]
	expect(session).toBeDefined()
	const command = `agent-browser --session ${session} --cdp 9222 --pin-tab`
	expect(browserCalls()).toContain('browser auth login')
	if (outcome === 'verification') expect(browserCalls().some((call) => call.startsWith('browser click '))).toBe(true)
	for (const args of browserArgs()) expect(args.startsWith(`${command.slice('agent-browser '.length)} `)).toBe(true)
	expect(result).toContain(command)
	expect(result).toMatch(outcome === 'submission' ? /submitted/i : /verification/i)
	expect(browserCalls()).not.toContain('browser tab close')
})

test('closes only the pinned Desktop tab if password submission fails', async () => {
	fixture('desktop', JSON.stringify({ profileName: 'Test', cdpPort: 9222, cdpURL: 'http://localhost:9222' }))
	fixture('fail')
	list([{ id, urls: [{ href: input.url }] }])
	await expect(tools().onepassword_login.execute({ profile }, context())).rejects.toThrow(/Browser sign-in/)
	const [open] = browserArgs()
	expect(open).toContain('--cdp 9222 --pin-tab open')
	expect(browserArgs().slice(-2)).toEqual(['tab close', 'close'].map(action => open.split(' open ')[0] + ' ' + action))
})

test('keeps a configured domain allowlist in a separate browser', async () => {
	fixture('desktop', JSON.stringify({ profileName: 'Test', cdpPort: 9222, cdpURL: 'http://localhost:9222' }))
	fixture('agent-browser.json', JSON.stringify({ allowedDomains: ['example.test'] }))
	list([{ id, urls: [{ href: input.url }] }])
	try {
		const result = await tools().onepassword_login.execute({ profile }, context())
		expect(result).toContain('Submitted the form')
		expect(browserArgs().join(' ')).not.toContain('--cdp')
	} finally {
		rmSync(join(dir, 'agent-browser.json'))
	}
})

test('keeps login isolated when no Amp Profile is selected', async () => {
	list([{ id, urls: [{ href: input.url }] }])
	const result = await tools().onepassword_login.execute({ profile }, context())
	const session = browserArgs()[0]?.match(/^--session (op-[a-f0-9]+) /)?.[1]
	expect(session).toBeDefined()
	expect(browserCalls()).toContain('browser auth login')
	for (const args of browserArgs()) {
		expect(args.startsWith(`--session ${session} `)).toBe(true)
		expect(args).not.toContain('--cdp')
		expect(args).not.toContain('--pin-tab')
	}
	expect(result).toContain(`agent-browser --session ${session}`)
})

test('does not open a browser for an unexpected selected Amp Profile endpoint', async () => {
	fixture('desktop', JSON.stringify({ profileName: 'Test', cdpPort: 9222, cdpURL: 'http://elsewhere.test:9222' }))
	list([{ id, urls: [{ href: input.url }] }])
	await expect(tools().onepassword_login.execute({ profile }, context())).rejects.toThrow(/endpoint/)
	expect(calls()).toContain('desktop')
	expect(browserCalls()).toEqual([])
})

test('keeps signup isolated when an Amp Profile is selected', async () => {
	fixture('desktop', JSON.stringify({ profileName: 'Test', cdpPort: 9222, cdpURL: 'http://localhost:9222' }))
	steps(true)
	await tools().onepassword_create_login.execute({ ...input, signupUrl }, context())
	const session = browserArgs()[0]?.match(/^--session (op-[a-f0-9]+) /)?.[1]
	expect(session).toBeDefined()
	expect(browserCalls()).toContain(`browser open ${signupUrl}`)
	expect(browserCalls()).toContain('browser auth login')
	for (const args of browserArgs()) {
		expect(args.startsWith(`--session ${session} `)).toBe(true)
		expect(args).not.toContain('--cdp')
		expect(args).not.toContain('--pin-tab')
	}
})

test('leaves ambiguous sign-ins for the user without filling or submitting either form', async () => {
	list([{ id, urls: [{ href: input.url }] }])
	steps('ambiguous')
	const result = await tools().onepassword_login.execute({ profile }, context())
	expect(result).toMatch(/several sign-in forms/i)
	expect(result).toContain('Desktop tab')
	expect(calls().some((call) => /op item get|browser (click|auth)/.test(call))).toBe(false)
})

test('a configured login cannot bypass validation on a multi-form page', async () => {
	process.env.AMP_1PASSWORD_PROFILES = JSON.stringify({
		staging: { url: input.url, vault: 'Amp', item: id, auto: true },
	})
	steps('multi-password', false)
	await expect(tools().onepassword_login.execute({ profile: 'staging' }, context())).rejects.toThrow(
		/Browser sign-in/,
	)
	expect(browserCalls()).not.toContain('browser auth login')
})

test.each(['verification', 'password'])('hands off %s after a single email submission', async (next) => {
	const urls = [{ href: input.url }]
	list([{ id, urls }])
	fixture(
		'item',
		JSON.stringify({ category: 'LOGIN', urls, fields: [{ purpose: 'USERNAME', value: input.username }] }) + '\n',
	)
	steps('address', 'filled', 'send', next, true, 'verification')
	const perform = mock(async () => {})
	const result = await tools().onepassword_login.execute({ profile }, { ...context(), ui: { perform } })
	expect(result).toMatch(/verification/i)
	expect(result).toContain('Desktop tab')
	expect(result).toMatch(/--session op-/)
	expect(result).not.toContain(input.username)
	expect(readFileSync(join(dir, 'browser-proxy'), 'utf8')).toBe(`${env.HTTPS_PROXY}\n${env.NO_PROXY}`)
	expect(result).not.toContain(env.HTTPS_PROXY)
	expect(perform).toHaveBeenCalledWith({ action: 'open-pane', args: { pane: 'desktop' } })
	expect(browserCalls().filter((call) => call.startsWith('browser click '))).toHaveLength(1)
	expect(browserCalls().includes('browser auth login')).toBe(next === 'password')
})

test('hands off email entry before an item read when browser config requires approval', async () => {
	list([{ id, urls: [{ href: input.url }] }])
	fixture('agent-browser.json', JSON.stringify({ confirmActions: ['plugin:amp-op:credential.read'] }))
	try {
		steps('address')
		const result = await tools().onepassword_login.execute({ profile }, context())
		expect(result).toContain('manual email entry')
		expect(calls().some((call) => /op item get|browser (click|auth)/.test(call))).toBe(false)
	} finally {
		rmSync(join(dir, 'agent-browser.json'))
	}
})

test('stops before email entry when the saved website no longer matches', async () => {
	list([{ id, urls: [{ href: input.url }] }])
	fixture(
		'item',
		JSON.stringify({
			category: 'LOGIN',
			urls: [{ href: 'https://elsewhere.test/' }],
			fields: [{ purpose: 'USERNAME', value: input.username }],
		}) + '\n',
	)
	steps('address', 'send', 'verification')
	await expect(tools().onepassword_login.execute({ profile }, context())).rejects.toThrow(/Browser sign-in/)
	expect(browserCalls().some((call) => /browser (click|auth)/.test(call))).toBe(false)
})

test('does not discover or use logins with unsafe or invalid primary URLs', async () => {
	const invalid = [
		'http://example.test/login',
		'https://user:pass@example.test/login',
		'https://example.test/login?redirect=other',
		'https://example.test/login#fragment',
		'/login',
	]
	const invalidIDs = ['b', 'c', 'd', 'e', 'f'].map((letter) => letter.repeat(26))
	list([
		{ id, tags: ['amp-created'], urls: [{ href: input.url }] },
		...invalid.map((url, index) => ({
			id: invalidIDs[index],
			tags: ['amp-created'],
			urls: [{ href: input.url }, { href: url, primary: true }],
		})),
	])
	const login = tools().onepassword_login
	const ctx = context(false)
	expect(JSON.parse(await login.execute({}, ctx)).map((entry: { profile: string }) => entry.profile)).toEqual([
		profile,
	])
	for (const invalidID of invalidIDs) {
		await expect(login.execute({ profile: `amp-${invalidID}` }, ctx)).rejects.toThrow()
	}
	expect(ctx.ui.confirm).not.toHaveBeenCalled()
	expect(browserCalls()).toEqual([])
})

test('does not open a browser for an unknown Amp item ID', async () => {
	list([{ id, tags: ['amp-created'], urls: [{ href: input.url }] }])
	const ctx = context(false)
	await expect(tools().onepassword_login.execute({ profile: `amp-${'b'.repeat(26)}` }, ctx)).rejects.toThrow()
	expect(ctx.ui.confirm).not.toHaveBeenCalled()
	expect(browserCalls()).toEqual([])
})

test('a homepage accepts only a direct sign-in page on its saved HTTPS origin', async () => {
	list([{ id, urls: [{ href: 'https://example.test/' }] }])
	const login = tools().onepassword_login
	const ctx = context(false)
	for (const loginUrl of [
		'http://example.test/login',
		'https://sub.example.test/login',
		'https://example.test:8443/login',
		signupUrl,
		`${input.url}?next=other`,
	]) {
		await expect(login.execute({ profile, loginUrl }, ctx)).rejects.toThrow()
	}
	expect(browserCalls()).toEqual([])
	await login.execute({ profile, loginUrl: input.url }, ctx)
	expect(browserCalls()).toContain(`browser open ${input.url}`)
	expect(ctx.ui.confirm).not.toHaveBeenCalled()
})

test('cannot override a saved login path or a configured profile destination', async () => {
	list([{ id, urls: [{ href: input.url }] }])
	process.env.AMP_1PASSWORD_PROFILES = JSON.stringify({
		staging: { url: 'https://example.test/', vault: 'Amp', item: id },
	})
	for (const name of [profile, 'staging']) {
		await expect(
			tools().onepassword_login.execute({ profile: name, loginUrl: signupUrl }, context()),
		).rejects.toThrow()
	}
	expect(browserCalls()).toEqual([])
})

test.each(['Amp', 'v'.repeat(26)])(
	'honors explicit approval on a discovered alias for vault %s',
	async (vault) => {
		list([{ id, vault: { id: 'v'.repeat(26) }, title: 'Website', urls: [{ href: input.url }] }])
		process.env.AMP_1PASSWORD_PROFILES = JSON.stringify({
			staging: { url: input.url, vault, item: 'Website', auto: false },
		})
		const ctx = context(false)
		await tools().onepassword_login.execute({ profile }, ctx)
		expect(ctx.ui.confirm).toHaveBeenCalledTimes(1)
		expect(browserCalls()).toEqual([])
	},
)

test('only preset commands that reference the exact Amp vault default to auto', async () => {
	process.env.AMP_1PASSWORD_PROFILES = JSON.stringify({
		allowed: { command: ['/usr/bin/example'], stdin: 'op://Amp/Example/token' },
		other: { command: ['/usr/bin/example'], stdin: 'op://Amp-private/Example/token' },
	})
	const result = JSON.parse(await tools().onepassword_login.execute({}, context(false)))
	expect(result.map((p: { auto: boolean }) => p.auto)).toEqual([true, false])
})

test('requires human approval for a static profile outside the Amp vault', async () => {
	process.env.AMP_1PASSWORD_PROFILES = JSON.stringify({
		staging: { url: input.url, vault: 'Personal', item: 'Website' },
	})
	const ctx = context(false)
	await tools().onepassword_login.execute({ profile: 'staging' }, ctx)
	expect(ctx.ui.confirm.mock.calls.map(([request]) => request.requireHuman)).toEqual([true])
	expect(browserCalls()).toEqual([])
})
