/** Data keys like `constructor` can also occur on Object.prototype. */
export function ownValue<T>(
	map: Readonly<Partial<Record<string, T>>> | undefined,
	key: string
): T | undefined {
	return map && Object.hasOwn(map, key) ? map[key] : undefined
}

/** Preserve any field name, including `__proto__`, while returning ordinary objects. */
export function setEntry<V>(
	record: Record<string, V>,
	key: string,
	value: NoInfer<V>
): void {
	if (key === '__proto__') {
		Object.defineProperty(record, key, {
			value,
			enumerable: true,
			configurable: true,
			writable: true
		})
	} else {
		record[key] = value
	}
}
