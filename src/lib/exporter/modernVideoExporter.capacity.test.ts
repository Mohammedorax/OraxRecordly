import { afterEach, describe, expect, it, vi } from "vitest";
import { getExportBackpressureProfile, limitUhdSubmissions } from "./exportTuning";
import { getExportFinalizationIdleTimeoutMs } from "./finalizationTimeout";
import { ModernVideoExporter } from "./modernVideoExporter";

class FakeEncoder {
	static async isConfigSupported() {
		return { supported: true };
	}
	state = "configured";
	encodeQueueSize = 0;
	configure() {}
	close() {
		this.state = "closed";
	}
	constructor(readonly callbacks: VideoEncoderInit) {}
}
async function setup() {
	vi.stubGlobal("VideoEncoder", FakeEncoder);
	const exporter = new ModernVideoExporter({
		width: 3840,
		height: 2160,
		frameRate: 30,
		bitrate: 20_000_000,
	} as ConstructorParameters<typeof ModernVideoExporter>[0]);
	await exporter["initializeEncoder"]();
	const encoder = exporter["encoder"] as unknown as FakeEncoder;
	return { exporter, encoder };
}
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
describe("UHD export backpressure", () => {
	it("bounds portrait and landscape output without changing HD", () => {
		for (const [width, height] of [
			[3840, 2160],
			[2160, 3840],
			[7680, 4320],
		]) {
			const dimensions = { width, height };
			expect(limitUhdSubmissions(43, dimensions, "realtime")).toBe(6);
			expect(limitUhdSubmissions(43, dimensions, "quality")).toBe(16);
			expect(limitUhdSubmissions(3, dimensions, "quality")).toBe(3);
			expect(
				getExportBackpressureProfile({
					...dimensions,
					frameRate: 30,
					encodeBackend: "webcodecs",
				}),
			).toMatchObject({ maxPendingFrames: 4, maxDecodeQueue: 4 });
		}
		expect(limitUhdSubmissions(72, { width: 1920, height: 1080 }, "quality")).toBe(72);
	});
	it("holds slots until MP4 accepts each packet in order", async () => {
		const { exporter, encoder } = await setup();
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const addVideoChunk = vi.fn().mockReturnValueOnce(blocked).mockResolvedValue(undefined);
		exporter["muxer"] = { addVideoChunk } as unknown as NonNullable<(typeof exporter)["muxer"]>;
		exporter["encodeQueue"] = 2;
		encoder.callbacks.output({ timestamp: 1 } as EncodedVideoChunk);
		encoder.callbacks.output({ timestamp: 2 } as EncodedVideoChunk);
		await Promise.resolve();
		expect(exporter["encodeQueue"]).toBe(2);
		expect(addVideoChunk).toHaveBeenCalledTimes(1);
		release();
		await exporter["pendingMuxing"];
		expect(addVideoChunk.mock.calls.map((c) => c[0].timestamp)).toEqual([1, 2]);
		expect(exporter["encodeQueue"]).toBe(0);
	});
	it("ignores late writes, packets and errors from an abandoned encoder", async () => {
		const { exporter, encoder } = await setup();
		let fail!: (err: Error) => void;
		const blocked = new Promise<void>((_, reject) => {
			fail = reject;
		});
		exporter["muxer"] = { addVideoChunk: () => blocked } as unknown as NonNullable<
			(typeof exporter)["muxer"]
		>;
		exporter["encodeQueue"] = 1;
		encoder.callbacks.output({} as EncodedVideoChunk);
		const old = exporter["pendingMuxing"];
		await Promise.resolve();
		exporter["disposeEncoder"]();
		await exporter["initializeEncoder"]();
		exporter["encodeQueue"] = 3;
		fail(new Error("discarded write"));
		encoder.callbacks.output({} as EncodedVideoChunk);
		encoder.callbacks.error(new DOMException("discarded error"));
		await old;
		expect(exporter["encodeQueue"]).toBe(3);
		expect(exporter["cancelled"]).toBe(false);
		expect(exporter["encoderError"]).toBeNull();
	});
	it("wakes a blocked producer on cancellation without leaking a timer", async () => {
		const { exporter } = await setup();
		vi.useFakeTimers();
		const wait = exporter["waitForEncodeCapacity"]();
		exporter.cancel();
		await wait;
		expect(vi.getTimerCount()).toBe(0);
	});
	it.each([
		[0, "encoder stalled"],
		[1, "MP4 write stalled"],
	] as const)("reports the right blocked stage with %i pending writes", async (count, msg) => {
		const { exporter } = await setup();
		vi.useFakeTimers();
		exporter["pendingMuxWrites"] = count;
		const check = expect(exporter["waitForEncodeCapacity"]()).rejects.toThrow(msg);
		await vi.advanceTimersByTimeAsync(getExportFinalizationIdleTimeoutMs({}));
		await check;
		expect(exporter["encodeCapacityWaiters"].size).toBe(0);
	});
});
