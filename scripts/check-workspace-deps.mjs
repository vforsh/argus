// Fails when a workspace package depends on another workspace package with a range whose floor is below
// that package's current version (e.g. client on core ^0.5.21 while core is 0.5.27). Such a range lets a
// consumer resolve an older core than the one the repo was built and tested against.
// `workspace:` ranges are not an option: packages ship with plain `npm publish`, which does not rewrite them.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const packagesDir = join(import.meta.dirname, '..', 'packages')
const manifests = readdirSync(packagesDir, { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => {
		const path = join(packagesDir, entry.name, 'package.json')
		return { path, json: JSON.parse(readFileSync(path, 'utf8')) }
	})
const versions = new Map(manifests.map(({ json }) => [json.name, json.version]))

const parse = (version) => version.split('.').map(Number)
const isBelow = (a, b) => {
	const [x, y] = [parse(a), parse(b)]
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]
	return false
}

const problems = []
for (const { path, json } of manifests) {
	for (const field of ['dependencies', 'peerDependencies', 'devDependencies']) {
		for (const [name, range] of Object.entries(json[field] ?? {})) {
			const current = versions.get(name)
			if (!current) continue
			const floor = /^\^?(\d+\.\d+\.\d+)$/.exec(range)?.[1]
			if (!floor) {
				problems.push(`${json.name}: ${field}.${name} is "${range}"; use ^<version>`)
			} else if (isBelow(floor, current)) {
				problems.push(`${json.name}: ${field}.${name} is "${range}" but ${name} is ${current} (${path})`)
			}
		}
	}
}

if (problems.length > 0) {
	console.error(`Workspace dependency ranges lag behind:\n  ${problems.join('\n  ')}`)
	process.exit(1)
}
