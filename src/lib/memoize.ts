type Entry<Args extends unknown[], V> = {
	promise: Promise<V>;
	at: number;
	args: Args;
	refreshing: boolean;
};

type CacheApi = { refreshAll: () => void; clearAll: () => void };

const caches: CacheApi[] = [];

/**
 * Drop every memoized value so the next caller reloads. The hourly static
 * refresh drives this; the realtime proto root clears too, costing a few
 * milliseconds to re-parse on the next fetch.
 */
export function clearMemoized(): void {
	for (const cache of caches) cache.clearAll();
}

/**
 * Reload every entry of every endless cache in the background, keeping the
 * old value until the new one resolves. Hourly static refresh uses this so
 * riders keep reading the previous shapes while fresh ones download, instead
 * of waiting out a cold reload. Finite caches are cleared as before: their
 * expires-soon values are cheap to rebuild on the next request.
 */
export function refreshMemoized(): void {
	for (const cache of caches) cache.refreshAll();
}

/**
 * Memoize an async loader by call arguments. Concurrent callers share one
 * in-flight load; a rejected load evicts itself so the next call retries.
 * With `ttlMs`, an entry older than it is replaced by a fresh load.
 *
 * `keyOf` overrides the default `JSON.stringify(args)` key for callers whose
 * arguments are big object graphs but whose identity is a few scalars — a
 * journey is keyed by its endpoints, date, time and filters, not by every
 * station object it was handed.
 */
export function memoize<Args extends unknown[], V>(
	load: (...args: Args) => Promise<V>,
	ttlMs = Number.POSITIVE_INFINITY,
	maxEntries = 100,
	keyOf?: (...args: Args) => string
): (...args: Args) => Promise<V> {
	const cache = new Map<string, Entry<Args, V>>();
	const endless = !Number.isFinite(ttlMs);

	const startRefresh = (key: string, entry: Entry<Args, V>): void => {
		if (entry.refreshing) return;
		entry.refreshing = true;
		const next = load(...entry.args);
		// Keep the old promise in `entry.promise` until `next` resolves, so
		// callers during the refresh still get the old value.
		next.then(
			() => {
				if (cache.get(key) === entry) entry.promise = next;
				entry.at = Date.now();
				entry.refreshing = false;
			},
			() => {
				entry.refreshing = false;
			}
		);
	};

	caches.push({
		refreshAll() {
			if (!endless) {
				cache.clear();
				return;
			}

			for (const [key, entry] of cache) startRefresh(key, entry);
		},
		clearAll() {
			cache.clear();
		},
	});

	return async (...args: Args) => {
		const now = Date.now();
		const key = keyOf ? keyOf(...args) : JSON.stringify(args);
		const hit = cache.get(key);
		if (hit && now - hit.at < ttlMs) return hit.promise;

		if (Number.isFinite(ttlMs) && cache.size >= maxEntries) {
			for (const [k, existing] of cache) {
				if (now - existing.at >= ttlMs) cache.delete(k);
			}

			if (cache.size >= maxEntries) {
				const oldestKey = cache.keys().next().value;
				if (oldestKey !== undefined) cache.delete(oldestKey);
			}
		}

		const entry: Entry<Args, V> = {
			promise: load(...args),
			at: now,
			args,
			refreshing: false,
		};
		cache.set(key, entry);
		entry.promise.catch(() => {
			// A stale entry rejecting after replacement must not evict the new one.
			if (cache.get(key) === entry) cache.delete(key);
		});

		return entry.promise;
	};
}
