import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('the browser provider releases a login only for its configured and saved HTTPS origin', () => {
	const dir = mkdtempSync(join(tmpdir(), 'provider-test-'))
	const op = join(dir, 'op')
	const url = 'https://accounts.example.test/login'
	const profile = { url, vault: 'Test', item: 'Example' }
	const protocol = 'agent-browser.plugin.v1'
	function resolve(savedURL: string, requestedURL = url) {
		const item = {
			category: 'LOGIN',
			urls: [{ href: savedURL }],
			fields: [
				{ purpose: 'USERNAME', value: 'sample' },
				{ purpose: 'PASSWORD', value: 'fixture' },
			],
		}
		const request = { profileName: 'example', itemRef: 'example', url: requestedURL }
		return JSON.parse(
			execFileSync('node', [join(import.meta.dir, 'provider.mjs'), op], {
				encoding: 'utf8',
				input: JSON.stringify({ protocol, type: 'credential.resolve', capability: 'credential.read', request }),
				env: {
					PATH: process.env.PATH,
					ITEM: JSON.stringify(item),
					AMP_1PASSWORD_PROFILES: JSON.stringify({ example: profile }),
				},
			}),
		)
	}
	try {
		writeFileSync(op, '#!/bin/sh\nprintf %s "$ITEM"\n', { mode: 0o700 })
		expect(resolve('https://accounts.example.test:443/')).toEqual({
			protocol,
			success: true,
			credential: { username: 'sample', password: 'fixture', url },
		})
		for (const other of [
			'http://accounts.example.test',
			'https://accounts.example.test:8443',
			'https://accounts.example.test.invalid',
		]) {
			expect(resolve(other)).toEqual({ protocol, success: false })
			expect(resolve(url, other)).toEqual({ protocol, success: false })
		}
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
