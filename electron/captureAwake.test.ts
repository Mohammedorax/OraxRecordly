import { afterEach, expect, it, vi } from "vitest";
import { setCaptureAwake } from "./captureAwake";

const blocker = vi.hoisted(() => ({
	start: vi.fn(() => 0),
	isStarted: vi.fn(() => true),
	stop: vi.fn(),
}));
vi.mock("electron", () => ({ powerSaveBlocker: blocker }));
afterEach(() => {
	setCaptureAwake(false);
	vi.clearAllMocks();
});
it("holds only one power token and releases it on repeated stop", () => {
	setCaptureAwake(true);
	setCaptureAwake(true);
	expect(blocker.start).toHaveBeenCalledTimes(1);
	expect(blocker.start).toHaveBeenCalledWith("prevent-app-suspension");
	setCaptureAwake(false);
	setCaptureAwake(false);
	expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(0);
});
it("recovers after a failed request without aborting capture", () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
	blocker.start.mockImplementationOnce(() => {
		throw Error("unavailable");
	});
	setCaptureAwake(true);
	setCaptureAwake(true);
	setCaptureAwake(false);
	expect(blocker.stop).toHaveBeenCalledTimes(1);
	warn.mockRestore();
});
