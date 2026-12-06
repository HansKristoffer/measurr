import { expect, test } from 'bun:test'
import pkg from '../package.json'

test('the runtime exports of every package entrypoint match the snapshot', async () => {
	const surface: Record<string, string[]> = {}
	for (const [entry, target] of Object.entries(pkg.exports)) {
		surface[entry] = Object.keys(await import(`../${target.bun}`)).sort()
	}
	expect(surface).toMatchSnapshot()
})
