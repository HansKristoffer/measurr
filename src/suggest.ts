/**
 * Lightweight Levenshtein suggestion helper for developer-facing config and schema errors.
 */

function levenshtein(a: string, b: string): number {
	const m = a.length
	const n = b.length
	if (m === 0) return n
	if (n === 0) return m

	let prev = new Array<number>(n + 1)
	let curr = new Array<number>(n + 1)
	for (let j = 0; j <= n; j++) prev[j] = j

	for (let i = 1; i <= m; i++) {
		curr[0] = i
		const ca = a.charCodeAt(i - 1)
		for (let j = 1; j <= n; j++) {
			const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
			const del = (prev[j] as number) + 1
			const ins = (curr[j - 1] as number) + 1
			const sub = (prev[j - 1] as number) + cost
			curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub
		}
		const swap = prev
		prev = curr
		curr = swap
	}
	return prev[n] as number
}

/** Returns the closest candidate name to `input`, or null when nothing is close enough. */
export function didYouMean(
	input: string,
	candidates: Iterable<string>
): string | null {
	if (!input) return null
	const needle = input.toLowerCase()
	const maxDistance = Math.max(1, Math.min(3, Math.ceil(needle.length * 0.4)))
	let best: string | null = null
	let bestLowerDist = Number.POSITIVE_INFINITY
	let bestExactDist = Number.POSITIVE_INFINITY

	for (const candidate of candidates) {
		if (!candidate) continue
		const lower = candidate.toLowerCase()
		const lowerDist = levenshtein(needle, lower)
		const isPrefixMatch =
			needle.length >= 2 &&
			(lower.startsWith(needle) || needle.startsWith(lower))
		if (lowerDist > maxDistance && !isPrefixMatch) continue

		const exactDist = levenshtein(input, candidate)
		if (
			lowerDist < bestLowerDist ||
			(lowerDist === bestLowerDist &&
				(exactDist < bestExactDist ||
					(exactDist === bestExactDist && best !== null && candidate < best)))
		) {
			best = candidate
			bestLowerDist = lowerDist
			bestExactDist = exactDist
		}
	}
	return best
}

/** Formats `. Did you mean "..."?` when a close candidate exists, otherwise an empty string. */
export function didYouMeanSuffix(
	input: string,
	candidates: Iterable<string>
): string {
	const match = didYouMean(input, candidates)
	return match ? `. Did you mean "${match}"?` : ''
}
