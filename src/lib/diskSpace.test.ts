import { describe, expect, it } from "vitest";
import {
	estimateMp4DiskSpace,
	evaluateDiskSpace,
	formatBytesForMessage,
	LOW_FREE_BYTES_WARNING,
	MIN_FREE_BYTES_FOR_CAPTURE,
} from "./diskSpace";

describe("disk space preflight", () => {
	it("refuses when the volume is too full to hold a take", () => {
		expect(evaluateDiskSpace(MIN_FREE_BYTES_FOR_CAPTURE - 1)).toBe("insufficient");
		expect(evaluateDiskSpace(0)).toBe("insufficient");
	});

	it("warns in the band between the two thresholds", () => {
		expect(evaluateDiskSpace(MIN_FREE_BYTES_FOR_CAPTURE)).toBe("low");
		expect(evaluateDiskSpace(LOW_FREE_BYTES_WARNING - 1)).toBe("low");
		expect(evaluateDiskSpace(LOW_FREE_BYTES_WARNING)).toBe("ok");
		expect(evaluateDiskSpace(500 * 1024 * 1024 * 1024)).toBe("ok");
	});

	it("does not block on an unreadable volume", () => {
		expect(evaluateDiskSpace(null)).toBe("ok");
		expect(evaluateDiskSpace(undefined)).toBe("ok");
		expect(evaluateDiskSpace(Number.NaN)).toBe("ok");
	});

	it("formats sizes for the message", () => {
		expect(formatBytesForMessage(3.5 * 1024 * 1024 * 1024)).toBe("3.5 GB");
		expect(formatBytesForMessage(640 * 1024 * 1024)).toBe("640 MB");
		expect(formatBytesForMessage(0)).toBe("0 MB");
	});
});

describe("MP4 disk estimates", () => {
	it("accounts for intermediate video, final audio and the edited stereo PCM track", () => {
		expect(estimateMp4DiskSpace(3600, 2_800_000, true)).toEqual({
			outputBytes: 1_346_400_000,
			tempBytes: 3_297_600_000,
		});
		expect(estimateMp4DiskSpace(3600, 2_800_000, false)?.tempBytes).toBe(2_606_400_000);
	});

	it("skips an unknown duration or encoding rate", () => {
		expect(estimateMp4DiskSpace(Infinity, 4_000_000, false)).toBeNull();
		expect(estimateMp4DiskSpace(10, 0, false)).toBeNull();
	});
});
