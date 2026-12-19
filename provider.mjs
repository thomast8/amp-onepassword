// agent-browser's credential.read protocol. stdout is a private pipe to agent-browser.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const protocol = 'agent-browser.plugin.v1'
function resolve() {
	const input = JSON.parse(readFileSync(0, 'utf8'))
	if (input.protocol !== protocol || input.type !== 'credential.resolve' || input.capability !== 'credential.read')
		return
	const { profileName, itemRef, url } = input.request
	const profiles = JSON.parse(process.env.AMP_1PASSWORD_PROFILES)
	if (profileName !== itemRef || !Object.hasOwn(profiles, profileName)) return
	const profile = profiles[profileName]
	if (profile.url !== url || new URL(url).protocol !== 'https:') return
	const item = JSON.parse(
		execFileSync(
			process.argv[2],
			['item', 'get', profile.item, '--vault', profile.vault, '--format=json', '--reveal'],
			{ stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, encoding: 'utf8' },
		),
	)
	const origin = new URL(url).origin
	if (
		item.category !== 'LOGIN' ||
		!item.urls.some((site) => {
			if (!URL.canParse(site.href)) return false
			const saved = new URL(site.href)
			return saved.protocol === 'https:' && saved.origin === origin
		})
	)
		return
	const username = item.fields.find((field) => field.purpose === 'USERNAME')?.value
	const password = item.fields.find((field) => field.purpose === 'PASSWORD')?.value
	if (username && password) return { username, password, url }
}

let credential
try {
	credential = resolve()
} catch {
	/* Never forward CLI errors or vault data as diagnostics. */
}
process.stdout.write(JSON.stringify({ protocol, success: !!credential, credential }))
