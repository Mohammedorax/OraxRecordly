import { afterEach, expect, it, vi } from "vitest";
import type { TrimRegion } from "@/components/video-editor/types";
import { AudioTranscodeProcessor } from "./audioTranscodeProcessor";

class Probe extends AudioTranscodeProcessor {
	queries: number[] = [];
	trims: TrimRegion[] = [];
	async check(trims: TrimRegion[], queries: number[]) {
		this.trims = trims;
		this.queries = queries;
		await this.processTrimOnlyAudio(
			{ getDecoderConfig: async () => ({}), read: () => null } as never,
			{} as never,
			trims,
		);
	}
	protected override cloneWithTimestamp(_src: AudioData, timestamp: number) {
		return { timestamp } as AudioData;
	}
	protected override async transcodeAudioStream(
		...args: Parameters<AudioTranscodeProcessor["transcodeAudioStream"]>
	) {
		const options = args[3]!;
		options.observeChunkTimestampUs!(500);
		options.observeChunkTimestampUs!(1000);
		expect(this.queries.map((t) => options.shouldSkipChunk!(t))).toEqual(
			this.queries.map((t) => this.isInTrimRegion(t, this.trims)),
		);
		const timestamps = this.queries.map((t) => t * 1000).reverse();
		expect(
			timestamps.map(
				(timestamp) => options.transformAudioData!({ timestamp } as AudioData)?.timestamp,
			),
		).toEqual(
			timestamps.map((timestamp) =>
				Math.max(
					0,
					timestamp - 500 - this.computeTrimOffset(timestamp / 1000, this.trims) * 1000,
				),
			),
		);
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
});
it("matches the linear trim decisions and exact offsets across independent packet and frame orders", async () => {
	vi.stubGlobal("AudioDecoder", { isConfigSupported: async () => ({ supported: true }) });
	const processor = new Probe();
	const ranges = [
		[0, 10],
		[10, 20],
		[21.7, 40.2],
		[90, 98.123],
	].map(([startMs, endMs], i) => ({ id: String(i), startMs, endMs }));
	const queries = [100, 0, 21.7, 10, 20, 40.2, 1, 98.123, 20, 90, NaN, Infinity, -Infinity];
	for (const trims of [
		[],
		ranges,
		[...ranges].reverse(),
		[...ranges, { id: "nested", startMs: 3, endMs: 14 }],
		[...ranges, { id: "empty", startMs: 150, endMs: 150 }],
		[{ id: "bad", startMs: NaN, endMs: 7 }],
	]) {
		await processor.check(trims, queries);
	}
	let seed = 43;
	const next = () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 4294967296;
	};
	for (let i = 0; i < 100; i++) {
		const trims = Array.from({ length: i }, (_, j) => ({
			id: String(j),
			startMs: 100 * j + next() * 30,
			endMs: 100 * j + 40 + next() * 59,
		}));
		await processor.check(
			trims,
			Array.from({ length: 128 }, () => next() * i * 101),
		);
	}
});
