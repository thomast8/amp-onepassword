import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const archiveHash = '1a4ee124f17d306bb280916be7cb51b0ff897944f776f2110d2d19b05b54824c'
const binaryHash = '4e23e0344b4631fbccac1fa70afa133289b341cb3565bbc80d228f66e709a050'
const url = 'https://cache.agilebits.com/dist/1P/op2/pkg/v2.44.0/op_linux_amd64_v2.44.0.zip'
const maxBytes = 100 * 1024 * 1024

async function hash(path: string, signal: AbortSignal): Promise<string> {
	const digest = createHash('sha256')
	for await (const chunk of createReadStream(path, { signal })) digest.update(chunk)
	return digest.digest('hex')
}

export async function opPath(signal: AbortSignal): Promise<string> {
	signal.throwIfAborted()
	if (!process.env.AMP_ORB) return 'op'
	if (process.platform !== 'linux' || process.arch !== 'x64') {
		throw new Error('1Password CLI bootstrap supports Linux x64 Orbs only')
	}

	const timeout = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
	const cache = join(homedir(), '.cache', 'amp-onepassword')
	const binary = join(cache, 'op-v2.44.0')
	await mkdir(cache, { recursive: true, mode: 0o700 })
	await chmod(cache, 0o700)
	try {
		if ((await hash(binary, timeout)) === binaryHash) {
			await chmod(binary, 0o700)
			timeout.throwIfAborted()
			return binary
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}

	const temp = await mkdtemp(join(cache, '.install-'))
	try {
		const archive = join(temp, 'op.zip')
		const response = await fetch(url, { signal: timeout })
		if (!response.ok || !response.body) throw new Error(`1Password CLI download failed: HTTP ${response.status}`)
		let bytes = 0
		const limit = new Transform({
			transform(chunk, _encoding, callback) {
				bytes += chunk.length
				callback(bytes > maxBytes ? new Error('1Password CLI archive is too large') : null, chunk)
			},
		})
		await pipeline(
			Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
			limit,
			createWriteStream(archive, { mode: 0o600 }),
			{ signal: timeout },
		)
		if ((await hash(archive, timeout)) !== archiveHash) throw new Error('1Password CLI archive checksum mismatch')

		const { stdout } = await promisify(execFile)('/usr/bin/unzip', ['-p', archive, 'op'], {
			encoding: 'buffer',
			maxBuffer: maxBytes,
			signal: timeout,
		})
		const extracted = join(temp, 'op')
		await writeFile(extracted, stdout, { mode: 0o700, signal: timeout })
		if ((await hash(extracted, timeout)) !== binaryHash) throw new Error('1Password CLI binary checksum mismatch')
		timeout.throwIfAborted()
		await rename(extracted, binary)
		return binary
	} finally {
		await rm(temp, { recursive: true, force: true })
	}
}
