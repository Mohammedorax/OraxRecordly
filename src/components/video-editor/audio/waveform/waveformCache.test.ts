import { describe, expect, it } from "vitest";

import { VersionedWaveformCache } from "./waveformCache";

describe("VersionedWaveformCache", () => {
	it("observes the byte budget across hits, version changes, and oversized entries", () => {
		const cache = new VersionedWaveformCache<Uint8Array>(24, 8, (value) => value.byteLength);
		const add = (key: string, length: number) => {
			cache.activate(key, key);
			cache.setIfCurrent(key, key, new Uint8Array(length));
		};
		add("a", 4);
		add("b", 4);
		cache.get("a");
		add("c", 4);
		expect(cache.get("b")).toBeUndefined();
		expect(cache.get("a")).toHaveLength(4);
		cache.activate("c", "next");
		cache.setIfCurrent("c", "next", new Uint8Array(3));
		expect(cache.get("a")).toHaveLength(4);
		add("large", 9);
		expect(cache.get("large")).toBeUndefined();
		expect(cache.get("a")).toHaveLength(4);
	});
	it("prunes superseded versions and rejects stale in-flight results", () => {
		const cache = new VersionedWaveformCache<string>(2);

		cache.activate("mic::100", "mic-v1");
		expect(cache.setIfCurrent("mic::100", "mic-v1", "version one")).toBe(true);

		cache.activate("mic::100", "mic-v2");
		expect(cache.get("mic-v1")).toBeUndefined();
		expect(cache.setIfCurrent("mic::100", "mic-v1", "stale version one")).toBe(false);
		expect(cache.setIfCurrent("mic::100", "mic-v2", "version two")).toBe(true);
		expect(cache.get("mic-v2")).toBe("version two");

		cache.activate("mic::100", "mic-v3");
		cache.deactivateIfCurrent("mic::100", "mic-v3");
		expect(cache.setIfCurrent("mic::100", "mic-v3", "failed version three")).toBe(false);
	});

	it("evicts the least recently used resource when the cache reaches its bound", () => {
		const cache = new VersionedWaveformCache<string>(2);

		cache.activate("mic-a", "mic-a-v1");
		cache.setIfCurrent("mic-a", "mic-a-v1", "a");
		cache.activate("mic-b", "mic-b-v1");
		cache.setIfCurrent("mic-b", "mic-b-v1", "b");
		expect(cache.get("mic-a-v1")).toBe("a");

		cache.activate("mic-c", "mic-c-v1");
		cache.setIfCurrent("mic-c", "mic-c-v1", "c");

		expect(cache.get("mic-a-v1")).toBe("a");
		expect(cache.get("mic-b-v1")).toBeUndefined();
		expect(cache.get("mic-c-v1")).toBe("c");
	});
});
