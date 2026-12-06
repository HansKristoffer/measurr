// Bundles every package entrypoint, read from the `bun` condition of `exports` in package.json.
import pkg from '../package.json'

const result = await Bun.build({
	entrypoints: Object.values(pkg.exports).map((target) => target.bun),
	root: './src',
	outdir: './dist',
	target: 'node',
	packages: 'external',
	splitting: true
})
if (!result.success) {
	for (const log of result.logs) console.error(log)
	process.exit(1)
}
