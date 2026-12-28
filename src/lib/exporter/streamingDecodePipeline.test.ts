import { afterEach, expect, it, vi } from "vitest";
import { decodeVideoStream } from "./streamingDecodePipeline";

afterEach(() => vi.unstubAllGlobals());
function fixture(count: number, duration = 33333) {
	const closed: ReturnType<typeof vi.fn>[] = [];
	let read = 0;
	const cancel = vi.fn();
	vi.stubGlobal(
		"VideoDecoder",
		class {
			state = "configured";
			decodeQueueSize = 0;
			constructor(private cb: VideoDecoderInit) {}
			configure() {}
			decode(chunk: EncodedVideoChunk) {
				const close = vi.fn();
				closed.push(close);
				this.cb.output({
					timestamp: chunk.timestamp,
					duration,
					close,
				} as unknown as VideoFrame);
			}
			async flush() {}
			close() {
				this.state = "closed";
			}
		},
	);
	const context = {
		decoder: null,
		cancelled: false,
		pendingFrames: [],
		maxDecodeQueue: 10,
		maxPendingFrames: 12,
		metadata: {
			width: 160,
			height: 90,
			codec: "vp8",
			duration: 10,
			streamDuration: 10,
			frameRate: 30,
			hasAudio: false,
		},
		demuxer: {
			getDecoderConfig: async () => ({}),
			read: () => ({
				getReader: () => ({
					cancel,
					read: async () =>
						read < count
							? { done: false, value: { timestamp: Math.round((read++ * 1e6) / 30) } }
							: { done: true },
				}),
			}),
		} as never,
	};
	const render = vi.fn(async (_frame: VideoFrame) => {});
	return {
		context,
		closed,
		render,
		cancel,
		run: (end = 10) =>
			decodeVideoStream(context, 30, undefined, undefined, render, [
				{ startSec: 0, endSec: end, speed: 1 },
			]),
	};
}
it("cancels a read with no remaining callbacks", async () => {
	const f = fixture(0);
	const controller = new AbortController();
	const stream = new ReadableStream({ cancel: f.cancel });
	Object.assign(f.context, { signal: controller.signal });
	Object.assign(f.context.demuxer, { read: () => stream });
	const pending = f.run();
	await vi.waitFor(() => expect(stream.locked).toBe(true));
	f.context.cancelled = true;
	controller.abort();
	await expect(pending).resolves.toBeUndefined();
	expect(f.cancel).toHaveBeenCalledTimes(1);
	expect(f.context.decoder).toBeNull();
});
it.each([0, 30])("rejects silent EOF after %i frames before padding", async (count) => {
	const f = fixture(count);
	await expect(f.run()).rejects.toThrow(/ended early/);
	expect(f.render.mock.calls.length).toBeLessThanOrEqual(count);
});
it("honors a long final frame", async () => {
	const f = fixture(1, 10000000);
	await f.run();
	expect(f.render).toHaveBeenCalledTimes(300);
});
it("releases borrowed frames and stops reading on render failure", async () => {
	const f = fixture(300);
	f.render.mockRejectedValueOnce(Error("paint"));
	await expect(f.run()).rejects.toThrow("paint");
	expect(f.cancel).toHaveBeenCalled();
	for (const close of f.closed) expect(close).toHaveBeenCalledTimes(1);
});
it("bounds tail work and preserves every selected timestamp", async () => {
	const f = fixture(300);
	await f.run(1);
	expect(f.render.mock.calls.map(([frame]) => frame.timestamp)).toEqual(
		Array.from({ length: 30 }, (_, i) => Math.round((i * 1e6) / 30)),
	);
	expect(f.closed.length).toBeLessThanOrEqual(60);
});
