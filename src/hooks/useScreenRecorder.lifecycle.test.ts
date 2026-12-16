import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useScreenRecorder } from "./useScreenRecorder";

const hooks = vi.hoisted(() => ({
	state: [] as unknown[],
	refs: [] as unknown[],
	stateIndex: 0,
	refIndex: 0,
}));
const notifications = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn() }));

vi.mock("react", () => ({
	useCallback: (callback: unknown) => callback,
	useEffect: () => undefined,
	useRef: (initial: unknown) => {
		const index = hooks.refIndex++;
		hooks.refs[index] ??= { current: initial };
		return hooks.refs[index];
	},
	useState: (initial: unknown) => {
		const index = hooks.stateIndex++;
		if (!(index in hooks.state)) hooks.state[index] = initial;
		return [
			hooks.state[index],
			(value: unknown) => {
				hooks.state[index] = value;
			},
		];
	},
}));
vi.mock("@/components/ui/toast", () => ({ toast: notifications }));
vi.mock("@/contexts/I18nContext", () => ({
	useScopedT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock("@/lib/diskSpaceGuard", () => ({ checkCaptureDiskSpace: async () => ({ verdict: "ok" }) }));

function renderRecorder() {
	hooks.stateIndex = 0;
	hooks.refIndex = 0;
	return useScreenRecorder();
}

class TestRecorder {
	static instances: TestRecorder[] = [];
	static isTypeSupported = (mimeType: string) => mimeType.startsWith("video/mp4");
	static failure: "construct" | "start" | null = null;
	state: RecordingState = "inactive";
	readonly mimeType = "video/mp4";
	ondataavailable: ((event: { data: Blob }) => void) | null = null;
	onstop: (() => Promise<void>) | null = null;
	onerror: ((event: Event) => void) | null = null;

	constructor(readonly stream: TestStream) {
		if (TestRecorder.failure === "construct") throw new Error("Unsupported encoder");
		TestRecorder.instances.push(this);
	}

	start() {
		if (TestRecorder.failure === "start") throw new Error("Encoder could not start");
		this.state = "recording";
	}

	stop() {
		this.state = "inactive";
	}

	async finish(data?: string) {
		this.state = "inactive";
		if (data) this.ondataavailable?.({ data: new Blob([data]) });
		await this.onstop?.();
	}
}

class TestTrack extends EventTarget {
	readyState: MediaStreamTrackState = "live";
	applyConstraints = vi.fn();
	getSettings = () => ({});
	stop = vi.fn(() => {
		this.readyState = "ended";
	});

	constructor(readonly kind: "audio" | "video") {
		super();
	}
}

class TestStream {
	constructor(private tracks: TestTrack[] = []) {}
	addTrack(track: TestTrack) {
		this.tracks.push(track);
	}
	getTracks = () => this.tracks;
	getVideoTracks = () => this.tracks.filter((track) => track.kind === "video");
	getAudioTracks = () => this.tracks.filter((track) => track.kind === "audio");
}

function setup({ native = false, systemAudio = false } = {}) {
	const track = new TestTrack(native ? "audio" : "video");
	const audioTrack = new TestTrack("audio");
	const stream = new TestStream(systemAudio ? [track, audioTrack] : [track]);
	const source = { id: "screen:123:0", name: "Screen" };
	const api = {
		getPlatform: async () => "win32",
		getSelectedSource: async () => source,
		getSources: async () => [source],
		isNativeWindowsCaptureAvailable: native ? async () => ({ available: true }) : undefined,
		startNativeScreenRecording: vi
			.fn()
			.mockResolvedValue({ success: true, microphoneFallbackRequired: true }),
		finishRecordingStartup: vi.fn().mockResolvedValue(undefined),
		setRecordingState: vi.fn().mockResolvedValue(undefined),
		setRecordingFinalizing: vi.fn(),
		hudOverlayClose: vi.fn(),
		setCountdownDelay: vi.fn().mockResolvedValue(undefined),
		setRecordingPreferences: vi.fn().mockResolvedValue(undefined),
		storeRecordedVideo: vi.fn().mockResolvedValue({ success: true, path: "recording.mp4" }),
		setCurrentVideoPath: vi.fn().mockResolvedValue(undefined),
		switchToEditor: vi.fn().mockResolvedValue(undefined),
	};
	vi.stubGlobal("window", { electronAPI: api });
	vi.stubGlobal("navigator", {
		mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
	});
	vi.stubGlobal("MediaRecorder", TestRecorder);
	vi.stubGlobal("MediaStream", TestStream);
	return { api, track, audioTrack };
}

async function startRecording(api: ReturnType<typeof setup>["api"], microphone = false) {
	const recorder = renderRecorder();
	recorder.setCountdownDelay(0);
	if (microphone) recorder.setMicrophoneEnabled(true);
	await renderRecorder().toggleRecording();
	await vi.waitFor(() => expect(api.finishRecordingStartup).toHaveBeenCalledOnce());
	expect(renderRecorder().recording).toBe(true);
}

beforeEach(() => {
	hooks.state = [];
	hooks.refs = [];
	TestRecorder.instances = [];
	TestRecorder.failure = null;
	vi.clearAllMocks();
});

afterEach(() => vi.unstubAllGlobals());

describe("screen recorder lifecycle", () => {
	it("reports frame discards for a silent browser capture without a separate audio stream", async () => {
		const { api, track } = setup();
		Object.assign(track, { stats: { discardedFrames: 7 } });
		await startRecording(api);
		expect(renderRecorder().getCaptureDrops()).toBe(7);
	});
	it("holds the quit guard through both native deletion and the final microphone event", async () => {
		const { api } = setup({ native: true });
		let deleted!: () => void;
		const deleteRecordingFile = vi.fn(
			() =>
				new Promise((resolve) => {
					deleted = () => resolve({ success: true });
				}),
		);
		Object.assign(api, {
			stopNativeScreenRecording: async () => ({ success: true, path: "take.mp4" }),
			deleteRecordingFile,
		});
		await startRecording(api, true);
		renderRecorder().cancelRecording();
		await vi.waitFor(() => expect(deleteRecordingFile).toHaveBeenCalledOnce());
		expect(api.setRecordingFinalizing.mock.calls).toEqual([[true, true]]);
		expect(api.setRecordingState.mock.calls).toEqual([[true]]);
		deleted();
		await Promise.resolve();
		expect(renderRecorder().finalizing).toBe(true);
		await TestRecorder.instances[0].finish();
		await vi.waitFor(() =>
			expect(api.setRecordingFinalizing).toHaveBeenLastCalledWith(false, true),
		);
		expect(api.setRecordingState).toHaveBeenLastCalledWith(false);
		expect(api.switchToEditor).not.toHaveBeenCalled();
	});

	it("reports a failed warm-start deletion and cancels a pending quit", async () => {
		const { api } = setup({ native: true });
		const deleteRecordingFile = vi.fn().mockResolvedValue({ success: false, error: "locked" });
		Object.assign(api, {
			pauseNativeScreenRecording: async () => ({ success: true }),
			startCountdown: async () => ({ success: false, cancelled: true }),
			stopNativeScreenRecording: async () => ({ success: true, path: "warm.mp4" }),
			deleteRecordingFile,
		});
		renderRecorder().setCountdownDelay(3);
		await renderRecorder().toggleRecording();
		await vi.waitFor(() => expect(api.finishRecordingStartup).toHaveBeenCalledOnce());
		expect(deleteRecordingFile).toHaveBeenCalledWith("warm.mp4");
		expect(api.setRecordingFinalizing.mock.calls).toEqual([
			[true, true],
			[false, false],
		]);
		expect(notifications.error).toHaveBeenCalledOnce();
		expect(renderRecorder().recording).toBe(false);
	});

	it("does not match a missing screen to an unrelated display with an empty display ID", async () => {
		const { api } = setup();
		api.getSources = async () => [{ id: "screen:456:0", name: "Other screen" }];
		vi.stubGlobal("alert", vi.fn());
		renderRecorder().setCountdownDelay(0);
		await renderRecorder().toggleRecording();
		await vi.waitFor(() => expect(api.finishRecordingStartup).toHaveBeenCalledOnce());
		expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
		expect(TestRecorder.instances).toHaveLength(0);
		expect(alert).toHaveBeenCalledOnce();
	});

	it("lets a timed stop finish exactly once and guards the HUD until persistence completes", async () => {
		const { api } = setup();
		const idle = renderRecorder();
		idle.stopRecording();
		expect(idle.getCapturedBytes()).toBeNull();
		expect(TestRecorder.instances).toHaveLength(0);
		await startRecording(api);
		const recorder = TestRecorder.instances[0];
		recorder.ondataavailable?.({ data: new Blob(["abc"]) });
		expect(idle.getCapturedBytes()).toBe(3);
		const active = renderRecorder();
		let finish!: () => void;
		api.switchToEditor.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		active.stopRecording();
		active.stopRecording();
		active.cancelRecording();
		const saving = recorder.finish("last");
		await vi.waitFor(() => expect(api.switchToEditor).toHaveBeenCalledOnce());
		expect(api.setRecordingFinalizing.mock.calls).toEqual([[true, true]]);
		expect(api.setRecordingFinalizing.mock.invocationCallOrder[0]).toBeLessThan(
			api.setRecordingState.mock.invocationCallOrder.at(-1)!,
		);
		expect(renderRecorder().finalizing).toBe(true);
		expect(api.hudOverlayClose).not.toHaveBeenCalled();
		expect(new TextDecoder().decode(api.storeRecordedVideo.mock.calls[0][0])).toBe("abclast");
		finish();
		await saving;
		expect(api.setRecordingFinalizing.mock.calls).toEqual([
			[true, true],
			[false, true],
		]);
		expect(api.setRecordingFinalizing.mock.invocationCallOrder[1]).toBeLessThan(
			api.hudOverlayClose.mock.invocationCallOrder[0],
		);
		expect(renderRecorder().finalizing).toBe(false);
	});

	it("cancels a pending quit when saving fails instead of opening a previous project", async () => {
		const { api } = setup();
		api.setCurrentVideoPath.mockRejectedValue(new Error("disk full"));
		await startRecording(api);
		await TestRecorder.instances[0].finish("saved");
		expect(api.setRecordingFinalizing).toHaveBeenLastCalledWith(false, false);
		expect(api.hudOverlayClose).not.toHaveBeenCalled();
		expect(api.switchToEditor).not.toHaveBeenCalled();
		expect(renderRecorder().finalizing).toBe(false);
	});

	it("warns once on disconnected system audio and continues recording video", async () => {
		const { api, audioTrack } = setup({ systemAudio: true });
		renderRecorder().setSystemAudioEnabled(true);
		await startRecording(api);
		audioTrack.dispatchEvent(new Event("ended"));
		audioTrack.dispatchEvent(new Event("ended"));
		expect(notifications.warning).toHaveBeenCalledOnce();
		expect(TestRecorder.instances[0].state).toBe("recording");
		await TestRecorder.instances[0].finish("video");
		expect(api.switchToEditor).toHaveBeenCalledOnce();
	});

	it("ignores an already finalized recorder and retains the encoder's final chunk", async () => {
		const { api } = setup();
		await startRecording(api);
		const recorder = TestRecorder.instances[0];
		recorder.onerror?.(new Event("error"));
		expect(notifications.warning).toHaveBeenCalledOnce();
		await recorder.finish("salvaged data");
		await recorder.finish("late event");
		expect(api.switchToEditor).toHaveBeenCalledOnce();
		expect(api.storeRecordedVideo).toHaveBeenCalledOnce();
	});

	it("signals cancellation before waiting for a blocked write", async () => {
		const { api } = setup();
		let written!: () => void;
		const disk = {
			openBrowserCapture: vi.fn().mockResolvedValue("take"),
			appendBrowserCapture: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						written = resolve;
					}),
			),
			closeBrowserCapture: vi.fn().mockResolvedValue({ success: true }),
		};
		Object.assign(api, disk);
		await startRecording(api);
		TestRecorder.instances[0].ondataavailable?.({ data: new Blob(["private"]) });
		await vi.waitFor(() => expect(disk.appendBrowserCapture).toHaveBeenCalledOnce());
		renderRecorder().cancelRecording();
		expect(disk.closeBrowserCapture).toHaveBeenCalledWith("take", true);
		written();
		await vi.waitFor(() => expect(renderRecorder().finalizing).toBe(false));
		expect(api.switchToEditor).not.toHaveBeenCalled();
	});

	it("writes before stop and drains the last chunk before opening the editor", async () => {
		const { api } = setup();
		const parts: string[] = [];
		const disk = {
			openBrowserCapture: vi.fn().mockResolvedValue("take"),
			appendBrowserCapture: vi.fn(async (_id: string, data: ArrayBuffer) => {
				parts.push(new TextDecoder().decode(data));
			}),
			closeBrowserCapture: vi.fn(async () => {
				expect(parts).toEqual(["first", "last"]);
				return { success: true, path: "recording.mp4" };
			}),
		};
		Object.assign(api, disk);
		await startRecording(api);
		const recorder = TestRecorder.instances[0];
		recorder.ondataavailable?.({ data: new Blob(["first"]) });
		await vi.waitFor(() => expect(parts).toEqual(["first"]));
		await recorder.finish("last");
		expect(disk.closeBrowserCapture).toHaveBeenCalledWith("take", false);
		expect(api.storeRecordedVideo).not.toHaveBeenCalled();
		expect(api.switchToEditor).toHaveBeenCalledOnce();
	});

	it("discards a pending browser take even if opening the file finishes late", async () => {
		const { api } = setup();
		let open!: (id: string) => void;
		const disk = {
			openBrowserCapture: vi.fn(
				() =>
					new Promise<string>((resolve) => {
						open = resolve;
					}),
			),
			appendBrowserCapture: vi.fn(),
			closeBrowserCapture: vi.fn(),
		};
		Object.assign(api, disk);
		await startRecording(api);
		TestRecorder.instances[0].ondataavailable?.({ data: new Blob(["discard me"]) });
		await vi.waitFor(() => expect(disk.openBrowserCapture).toHaveBeenCalledOnce());
		renderRecorder().cancelRecording();
		open("take");
		await vi.waitFor(() => expect(disk.closeBrowserCapture).toHaveBeenCalledWith("take", true));
		expect(disk.appendBrowserCapture).not.toHaveBeenCalled();
		expect(api.switchToEditor).not.toHaveBeenCalled();
	});

	it("releases a late desktop stream without starting capture after cancellation", async () => {
		const { api, track } = setup();
		let resolveStream!: (stream: TestStream) => void;
		const pending = new Promise<TestStream>((resolve) => {
			resolveStream = resolve;
		});
		let finishReset!: () => void;
		api.setRecordingState.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				finishReset = resolve;
			}),
		);
		vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(
			pending as unknown as Promise<MediaStream>,
		);
		renderRecorder().setCountdownDelay(0);
		renderRecorder().setMicrophoneEnabled(true);
		renderRecorder().toggleRecording();
		await vi.waitFor(() => expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce());
		renderRecorder().cancelRecording();
		resolveStream(new TestStream([track]));
		await vi.waitFor(() => expect(api.setRecordingState).toHaveBeenCalledWith(false));
		expect(track.readyState).toBe("ended");
		finishReset();
		await vi.waitFor(() => expect(api.finishRecordingStartup).toHaveBeenCalledOnce());
		expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
		expect(TestRecorder.instances).toHaveLength(0);
		expect(api.setRecordingState).not.toHaveBeenCalledWith(true);
		expect(renderRecorder().recording).toBe(false);
	});

	it("resets Electron's recording state before storing a take when its source stops", async () => {
		const { api, track } = setup();
		await startRecording(api);
		api.storeRecordedVideo.mockImplementation(async () => {
			expect(api.setRecordingState.mock.calls).toEqual([[true], [false]]);
			expect(renderRecorder()).toMatchObject({
				recording: false,
				paused: false,
				finalizing: true,
			});
			return { success: true, path: "recording.mp4" };
		});
		await TestRecorder.instances[0].finish("recorded bytes");
		expect(api.switchToEditor).toHaveBeenCalledOnce();
		expect(track.stop).toHaveBeenCalledOnce();
		expect(renderRecorder().finalizing).toBe(false);
	});

	it("returns to idle with a visible error when a recorder stops without video", async () => {
		const { api } = setup();
		await startRecording(api);
		await TestRecorder.instances[0].finish();
		expect(api.setRecordingState.mock.calls).toEqual([[true], [false]]);
		expect(api.storeRecordedVideo).not.toHaveBeenCalled();
		expect(notifications.error).toHaveBeenCalledWith(
			"Failed to save the recording.",
			expect.anything(),
		);
		expect(renderRecorder()).toMatchObject({ recording: false, finalizing: false });
	});

	it("stops and saves when the video source ends while its audio track is still live", async () => {
		const { api, track, audioTrack } = setup({ systemAudio: true });
		renderRecorder().setSystemAudioEnabled(true);
		await startRecording(api);
		const recorder = TestRecorder.instances[0];
		track.readyState = "ended";
		track.dispatchEvent(new Event("ended"));
		expect(audioTrack.readyState).toBe("live");
		expect(recorder.state).toBe("inactive");
		await recorder.finish("captured video and audio");
		expect(api.switchToEditor).toHaveBeenCalledOnce();
		expect(audioTrack.readyState).toBe("ended");
	});

	it("discards the final data event after the user cancels browser capture", async () => {
		const { api } = setup();
		await startRecording(api);
		renderRecorder().cancelRecording();
		await TestRecorder.instances[0].finish("final chunk emitted after stop");
		expect(api.setRecordingState.mock.calls).toEqual([[true], [false]]);
		expect(api.storeRecordedVideo).not.toHaveBeenCalled();
		expect(notifications.error).not.toHaveBeenCalled();
	});

	it.each([
		"construct",
		"start",
	] as const)("releases the fallback mic when the recorder fails to %s", async (failure) => {
		const { api, track } = setup({ native: true });
		TestRecorder.failure = failure;
		await startRecording(api, true);
		expect(track.stop).toHaveBeenCalledOnce();
		expect(notifications.error).toHaveBeenCalledOnce();
		expect(api.setRecordingState).toHaveBeenCalledWith(true);
	});
});
