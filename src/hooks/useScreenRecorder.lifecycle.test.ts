import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useScreenRecorder } from "./useScreenRecorder";

const hooks = vi.hoisted(() => ({
	state: [] as unknown[],
	refs: [] as unknown[],
	stateIndex: 0,
	refIndex: 0,
}));
const notifications = vi.hoisted(() => ({ error: vi.fn() }));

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

	constructor() {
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
