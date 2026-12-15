import { afterEach, expect, it, vi } from "vitest";
import { createBrowserRecordingWriter } from "./browserRecordingWriter";

function stalledDisk() {
	vi.useFakeTimers();
	let resume!: () => void;
	const write = new Promise<boolean>((resolve) => {
		resume = () => resolve(false);
	});
	const api = {
		openBrowserCapture: vi.fn(async () => "id"),
		appendBrowserCapture: vi.fn(() => write),
		abandonBrowserCapture: vi.fn(async () => undefined),
		closeBrowserCapture: vi.fn(async () => ({ success: true })),
	};
	vi.stubGlobal("window", { electronAPI: api });
	const stop = vi.fn();
	const writer = createBrowserRecordingWriter("recording-77.webm", stop);
	writer.write(new Blob(["first"]));
	return { writer, stop, api, resume };
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("interrupts once when small chunks queue without progress and drains the final chunk", async () => {
	const { writer, stop, api, resume } = stalledDisk();
	await vi.advanceTimersByTimeAsync(10000);
	writer.write(new Blob(["second"]));
	expect(stop).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(5000);
	expect(stop).toHaveBeenCalledOnce();
	writer.write(new Blob(["final"]));
	await vi.advanceTimersByTimeAsync(20000);
	resume();
	await expect(writer.finish()).resolves.toEqual({ success: true, interrupted: true });
	expect(api.appendBrowserCapture).toHaveBeenCalledTimes(3);
	expect(api.closeBrowserCapture).toHaveBeenCalledWith("id", false);
	expect(stop).toHaveBeenCalledOnce();
});

it("does not stop an idle recorder or report a false stall after explicit stop", async () => {
	const { writer, stop, resume } = stalledDisk();
	const saved = writer.finish();
	await vi.advanceTimersByTimeAsync(30000);
	resume();
	await expect(saved).resolves.toEqual({ success: true, interrupted: false });
	expect(stop).not.toHaveBeenCalled();
});

it("times out a permanently stalled final write and preserves its partial recording", async () => {
	const { writer, api, stop, resume } = stalledDisk();
	await vi.advanceTimersByTimeAsync(15000);
	expect(stop).toHaveBeenCalledOnce();
	writer.write(new Blob(["tail"]));
	const drained = expect(writer.finish()).rejects.toThrow("stalled");
	await vi.advanceTimersByTimeAsync(45000);
	await drained;
	expect(api.abandonBrowserCapture).toHaveBeenCalledExactlyOnceWith("id");
	resume();
	await vi.advanceTimersByTimeAsync(1);
	expect(api.appendBrowserCapture).toHaveBeenCalledTimes(1);
	expect(api.closeBrowserCapture).not.toHaveBeenCalled();
	expect(stop).toHaveBeenCalledOnce();
});

it("extends the final drain timeout when writes are progressing", async () => {
	const { writer, api, resume } = stalledDisk();
	let second!: () => void;
	api.appendBrowserCapture.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				second = () => resolve(false);
			}),
	);
	writer.write(new Blob(["tail"]));
	const saved = writer.finish();
	await vi.advanceTimersByTimeAsync(35000);
	second();
	await vi.advanceTimersByTimeAsync(35000);
	resume();
	await expect(saved).resolves.toEqual({ success: true, interrupted: false });
	expect(api.abandonBrowserCapture).not.toHaveBeenCalled();
});

it("retires an open request that arrives after finalization timed out", async () => {
	const { writer, api } = stalledDisk();
	let release!: () => void;
	api.openBrowserCapture.mockImplementationOnce(
		() =>
			new Promise<string>((resolve) => {
				release = () => resolve("late");
			}),
	);
	const failure = expect(writer.finish()).rejects.toThrow("stalled");
	await vi.advanceTimersByTimeAsync(45000);
	await failure;
	expect(api.abandonBrowserCapture).not.toHaveBeenCalled();
	release();
	await vi.advanceTimersByTimeAsync(1);
	expect(api.abandonBrowserCapture).toHaveBeenCalledExactlyOnceWith("late");
	expect(api.appendBrowserCapture).not.toHaveBeenCalled();
	expect(api.closeBrowserCapture).not.toHaveBeenCalled();
});

it("removes the watchdog after cancellation", async () => {
	const { writer, stop, resume } = stalledDisk();
	await vi.advanceTimersByTimeAsync(1);
	await writer.discard();
	await vi.advanceTimersByTimeAsync(30000);
	resume();
	expect(stop).not.toHaveBeenCalled();
});
