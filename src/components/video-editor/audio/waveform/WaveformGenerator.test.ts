import { afterEach, describe, expect, it, vi } from "vitest";
import { WaveformGenerator } from "./WaveformGenerator";

const { terminate, postMessage } = vi.hoisted(() => ({ terminate: vi.fn(), postMessage: vi.fn() }));
vi.mock("./waveform.worker?worker", () => ({
	default: class extends EventTarget {
		terminate = terminate;
		postMessage({ requestId }: { requestId: number }) {
			postMessage();
			queueMicrotask(() =>
				this.dispatchEvent(
					new MessageEvent("message", {
						data: { requestId, peaks: new Float32Array([1]) },
					}),
				),
			);
		}
	},
}));

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("waveform lifetime", () => {
	it("defers decoding, shares live consumers and closes resources after idling", async () => {
		vi.useFakeTimers();
		const close = vi.fn(async () => undefined);
		const decode = vi.fn(async () => ({
			duration: 1,
			numberOfChannels: 1,
			getChannelData: () => new Float32Array([1]),
		}));
		vi.stubGlobal(
			"AudioContext",
			class {
				close = close;
				decodeAudioData = decode;
			},
		);
		const fetch = vi.fn(async () => ({
			ok: true,
			arrayBuffer: async () => new ArrayBuffer(1),
		}));
		vi.stubGlobal("fetch", fetch);
		const generator = new WaveformGenerator();
		expect(fetch).not.toHaveBeenCalled();
		const a = new AbortController();
		const first = generator.generate("file:///demo.wav", 10, 0, a.signal);
		const second = generator.generate("file:///demo.wav", 10);
		a.abort();
		await expect(first).rejects.toMatchObject({ name: "AbortError" });
		await expect(second).resolves.toMatchObject({ durationMs: 1000 });
		expect(fetch).toHaveBeenCalledOnce();
		expect(decode).toHaveBeenCalledOnce();
		expect(postMessage).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(10001);
		expect(close).toHaveBeenCalledOnce();
		expect(terminate).toHaveBeenCalledOnce();
		await generator.generate("file:///demo.wav", 10);
		expect(fetch).toHaveBeenCalledOnce();
	});
	it("skips a queued request after its last consumer leaves", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const generator = new WaveformGenerator();
		const controller = new AbortController();
		const next = generator.generate("file:///stale.wav", 10, 0, controller.signal);
		controller.abort();
		await expect(next).rejects.toMatchObject({ name: "AbortError" });
		expect(fetch).not.toHaveBeenCalled();
	});
});
