import { expect, it } from "vitest";
import { estimateCaptureSeconds, normalizeLimits, reachedLimit } from "./recordingLimits";

it("reserves room for both the current take and its remux without estimating unknown rates", () => {
	const mib = 1024 ** 2;
	expect(estimateCaptureSeconds(100, 100 * mib, 1060 * mib)).toBe(100);
	expect(estimateCaptureSeconds(100, 100 * mib, 800 * mib)).toBe(0);
	expect(estimateCaptureSeconds(100, null, 900 * mib)).toBeNull();
	expect(estimateCaptureSeconds(9, 1, null)).toBeNull();
});
it("never stops on missing or malformed preferences", () => {
	for (const data of [
		undefined,
		null,
		{},
		{ minutes: -1, mebibytes: Infinity },
		{ minutes: "5", mebibytes: 1 },
	]) {
		expect(reachedLimit(normalizeLimits(data), 1e8, 1e12)).toBeNull();
	}
});
it("stops at the first active threshold and handles unavailable byte counts", () => {
	const limits = normalizeLimits({ minutes: 5, mebibytes: 100 });
	expect(reachedLimit(limits, 299, 100 * 1024 ** 2 - 1)).toBeNull();
	expect(reachedLimit(limits, 299, null)).toBeNull();
	expect(reachedLimit(limits, 300, null)).toBe("duration");
	expect(reachedLimit(limits, 3, 100 * 1024 ** 2)).toBe("size");
});
