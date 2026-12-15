export class VersionedWaveformCache<T> {
	private readonly values = new Map<string, T>();
	private readonly latestKeyByScope = new Map<string, string>();
	private readonly scopeByKey = new Map<string, string>();

	constructor(
		private readonly maxEntries: number,
		private readonly maxBytes = Infinity,
		private readonly sizeOf: (value: T) => number = () => 0,
	) {
		if (!Number.isInteger(maxEntries) || maxEntries < 1) {
			throw new RangeError("Waveform cache size must be a positive integer");
		}
		if (!(maxBytes > 0)) throw new RangeError("Waveform byte budget must be positive");
	}

	activate(scope: string, key: string): void {
		const previousKey = this.latestKeyByScope.get(scope);
		if (previousKey && previousKey !== key) {
			this.values.delete(previousKey);
			this.scopeByKey.delete(previousKey);
		}
		this.latestKeyByScope.set(scope, key);
	}

	get(key: string): T | undefined {
		const value = this.values.get(key);
		if (value === undefined) {
			return undefined;
		}

		this.values.delete(key);
		this.values.set(key, value);
		return value;
	}

	setIfCurrent(scope: string, key: string, value: T): boolean {
		if (this.latestKeyByScope.get(scope) !== key) {
			return false;
		}
		// An uncacheable result should not evict every other resource.
		if (this.sizeOf(value) > this.maxBytes) {
			this.deactivateIfCurrent(scope, key);
			return false;
		}

		this.values.delete(key);
		this.values.set(key, value);
		this.scopeByKey.set(key, scope);
		this.evictOverflow();
		return true;
	}

	deactivateIfCurrent(scope: string, key: string): void {
		if (this.latestKeyByScope.get(scope) === key && !this.values.has(key)) {
			this.latestKeyByScope.delete(scope);
		}
	}

	private evictOverflow(): void {
		// At most 24 peaks arrays. Recounting here keeps replacement, invalidation
		// and stale-request handling independent of the byte budget.
		let bytes = 0;
		if (Number.isFinite(this.maxBytes)) {
			for (const value of this.values.values()) bytes += this.sizeOf(value);
		}
		while (this.values.size > this.maxEntries || bytes > this.maxBytes) {
			const oldestKey = this.values.keys().next().value;
			if (oldestKey === undefined) {
				return;
			}

			const evicted = this.values.get(oldestKey);
			if (evicted !== undefined) bytes -= this.sizeOf(evicted);
			this.values.delete(oldestKey);
			const scope = this.scopeByKey.get(oldestKey);
			this.scopeByKey.delete(oldestKey);
			if (scope && this.latestKeyByScope.get(scope) === oldestKey) {
				this.latestKeyByScope.delete(scope);
			}
		}
	}
}
