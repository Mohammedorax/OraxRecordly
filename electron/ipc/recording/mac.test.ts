import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as state from "../state";
import { attachNativeCaptureLifecycle } from "./mac";

const send = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
	BrowserWindow: {
		getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }],
	},
}));
vi.mock("../cursor/telemetry", () => ({}));
vi.mock("../utils", () => ({}));
vi.mock("./diagnostics", () => ({}));

function startCapture() {
	const helper = new EventEmitter() as ChildProcessWithoutNullStreams;
	state.setNativeCaptureProcess(helper);
	state.setNativeCaptureTargetPath("active.mp4");
	state.setNativeCaptureSystemAudioPath("active.system.m4a");
	state.setNativeCaptureMicrophonePath("active.mic.m4a");
	state.setNativeScreenRecordingActive(true);
	attachNativeCaptureLifecycle(helper);
	return helper;
}

afterEach(() => {
	send.mockClear();
	state.setNativeCaptureProcess(null);
	state.setNativeCaptureTargetPath(null);
	state.setNativeCaptureSystemAudioPath(null);
	state.setNativeCaptureMicrophonePath(null);
	state.setNativeScreenRecordingActive(false);
	state.setNativeCaptureStopRequested(false);
	state.setNativeCapturePaused(false);
});

describe("macOS native capture lifecycle", () => {
	it("ignores a delayed close after a replacement helper takes ownership", () => {
		const previous = startCapture();
		const active = startCapture();
		previous.emit("close", 1);

		expect(state.nativeCaptureProcess).toBe(active);
		expect(state.nativeScreenRecordingActive).toBe(true);
		expect(state.nativeCaptureTargetPath).toBe("active.mp4");
		expect(state.nativeCaptureSystemAudioPath).toBe("active.system.m4a");
		expect(state.nativeCaptureMicrophonePath).toBe("active.mic.m4a");
		expect(send).not.toHaveBeenCalled();
	});

	it("clears pause state and reports an unexpected exit exactly once", () => {
		const active = startCapture();
		state.setNativeCapturePaused(true);
		active.emit("close", 1);
		active.emit("close", 1);

		expect(state.nativeCaptureProcess).toBeNull();
		expect(state.nativeScreenRecordingActive).toBe(false);
		expect(state.nativeCapturePaused).toBe(false);
		expect(send.mock.calls.map(([channel]) => channel)).toEqual([
			"recording-state-changed",
			"recording-interrupted",
		]);
	});

	it("keeps the output path available during a requested stop", () => {
		const active = startCapture();
		state.setNativeCaptureStopRequested(true);
		active.emit("close", 0);

		expect(state.nativeCaptureProcess).toBeNull();
		expect(state.nativeCaptureTargetPath).toBe("active.mp4");
		expect(send).not.toHaveBeenCalled();
	});
});
