import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkCaptureDiskSpace } from "@/lib/diskSpaceGuard";
import { monitorCaptureSpace } from "./captureSpaceMonitor";

vi.mock("@/lib/diskSpaceGuard", () => ({ checkCaptureDiskSpace: vi.fn() }));
beforeEach(() => {
	vi.useFakeTimers();
	vi.resetAllMocks();
});
afterEach(() => {
	vi.useRealTimers();
});

it("warns once on a high write rate and stops before the remux would fill the disk", async () => {
	const warn = vi.fn(),
		stop = vi.fn();
	let bytes = 0;
	vi.mocked(checkCaptureDiskSpace).mockResolvedValue({
		verdict: "ok",
		availableBytes: 3 * 1024 ** 3,
	});
	const cleanup = monitorCaptureSpace(() => bytes, warn, stop);
	bytes = 200 * 1024 ** 2;
	await vi.advanceTimersByTimeAsync(5000);
	expect(warn).toHaveBeenCalledOnce();
	bytes *= 2;
	await vi.advanceTimersByTimeAsync(5000);
	expect(warn).toHaveBeenCalledOnce();
	expect(stop).not.toHaveBeenCalled();
	bytes = 3 * 1024 ** 3;
	await vi.advanceTimersByTimeAsync(20000);
	expect(stop).toHaveBeenCalledOnce();
	cleanup();
});

it("shares the same free-space sample with the HUD and invalidates unavailable data", async () => {
	const sample = vi.fn();
	vi.mocked(checkCaptureDiskSpace)
		.mockResolvedValueOnce({ verdict: "ok", availableBytes: 4 * 1024 ** 3 })
		.mockResolvedValueOnce({ verdict: "ok", availableBytes: null });
	const cleanup = monitorCaptureSpace(() => 512, vi.fn(), vi.fn(), sample);
	await vi.advanceTimersByTimeAsync(10000);
	expect(sample.mock.calls).toEqual([[4 * 1024 ** 3], [null]]);
	expect(checkCaptureDiskSpace).toHaveBeenCalledTimes(2);
	cleanup();
});

it("does not stop a new take on a delayed low-space result", async () => {
	const warn = vi.fn(),
		stop = vi.fn();
	let resolve!: () => void;
	vi.mocked(checkCaptureDiskSpace).mockReturnValue(
		new Promise((done) => {
			resolve = () => done({ verdict: "insufficient", availableBytes: 1 });
		}),
	);
	const cleanup = monitorCaptureSpace(() => null, warn, stop);
	await vi.advanceTimersByTimeAsync(20000);
	expect(checkCaptureDiskSpace).toHaveBeenCalledOnce();
	cleanup();
	resolve();
	await vi.advanceTimersByTimeAsync(20000);
	expect(stop).not.toHaveBeenCalled();
	expect(warn).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});
