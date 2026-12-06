import { describe, expect, it, vi } from "vitest";

import { AudioProcessor, softLimitOfflineMixPeaksInPlace } from "./audioEncoder";

type OfflineRenderTestHarness = AudioProcessor & {
	decodeAudioFromUrl(url: string): Promise<AudioBuffer | null>;
	getMediaDurationSec(url: string): Promise<number>;
	loadAudioFileDemuxer(audioPath: string): Promise<unknown>;
	prepareOfflineRender(
		videoUrl: string,
		trimRegions: never[],
		speedRegions: never[],
		audioRegions: never[],
		sourceAudioFallbackPaths: string[],
		sourceAudioFallbackStartDelayMsByPath?: Record<string, number>,
	): Promise<{
		mainBufferEntry: { buffer: AudioBuffer; gain: number } | null;
		companionEntries: Array<{ buffer: AudioBuffer; startDelaySec: number; gain: number }>;
	} | null>;
	renderAndMuxOfflineAudio(
		videoUrl: string,
		trimRegions: never[],
		speedRegions: never[],
		audioRegions: never[],
		sourceAudioFallbackPaths: string[],
		sourceAudioFallbackStartDelayMsByPath: Record<string, number> | undefined,
		muxer: unknown,
	): Promise<void>;
	renderChunked(
		prepared: {
			mainBufferEntry: null;
			companionEntries: [];
			regionEntries: [];
			mutedSourceOutputRangesSec: [];
			slices: [];
			outputDurationMs: number;
			numChannels: number;
		},
		totalOutputSec: number,
		onChunk: (
			rendered: AudioBuffer,
			outputOffsetSec: number,
			chunkIndex: number,
		) => Promise<void>,
	): Promise<void>;
};

function fakeAudioBuffer(channels: Float32Array[]): AudioBuffer {
	return {
		numberOfChannels: channels.length,
		getChannelData: (channel: number) => channels[channel],
	} as AudioBuffer;
}

function fakePcmAudioBuffer(channels: Float32Array[]): AudioBuffer {
	return {
		numberOfChannels: channels.length,
		length: channels[0]?.length ?? 0,
		getChannelData: (channel: number) => channels[channel],
	} as unknown as AudioBuffer;
}

describe("AudioProcessor offline render preparation", () => {
	it("routes a muted full-track clip through offline audio rendering", async () => {
		const processor = new AudioProcessor();
		const render = vi
			.spyOn(processor as unknown as OfflineRenderTestHarness, "renderAndMuxOfflineAudio")
			.mockResolvedValue();
		const clips = [
			{ id: "clip", startMs: 0, endMs: 1000, sourceStartMs: 0, speed: 1, muted: true },
		];
		const muxer = {} as never;
		await processor.process(
			null,
			muxer,
			"recording.mp4",
			[],
			[],
			undefined,
			[],
			[],
			undefined,
			undefined,
			clips,
		);
		expect(render).toHaveBeenCalledWith(
			"recording.mp4",
			[],
			[],
			[],
			[],
			undefined,
			undefined,
			clips,
			muxer,
		);
	});

	it("skips audio entirely when the recording has no decodable audio sources", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		vi.spyOn(processor, "decodeAudioFromUrl").mockResolvedValue(null);
		const muxer = { addAudioChunk: vi.fn() };
		const clips = [
			{ id: "clip", startMs: 0, endMs: 1000, sourceStartMs: 0, speed: 1, muted: true },
		];

		await expect(
			processor.process(
				null,
				muxer as never,
				"file:///tmp/silent.mp4",
				[],
				[],
				undefined,
				[],
				[],
				undefined,
				undefined,
				clips,
			),
		).resolves.toBeUndefined();
		expect(muxer.addAudioChunk).not.toHaveBeenCalled();
	});

	it("returns no WAV instead of failing when edited audio cannot be decoded", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		vi.spyOn(processor, "decodeAudioFromUrl").mockResolvedValue(null);

		await expect(
			processor.renderEditedAudioTrack("file:///tmp/silent.mp4"),
		).resolves.toBeNull();
	});

	it("reports an unreadable imported clip even if the recording has its own audio", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const main = { duration: 1, numberOfChannels: 1 } as AudioBuffer;
		vi.spyOn(processor, "decodeAudioFromUrl").mockImplementation(async (path) =>
			path.endsWith(".mp4") ? main : null,
		);
		const clip = {
			id: "voice",
			audioPath: "D:\\recordings\\voice.wav",
			startMs: 0,
			endMs: 700,
			volume: 1,
		};
		await expect(
			processor.renderEditedAudioTrack("recording.mp4", [], [], [clip]),
		).rejects.toThrow(/Imported audio could not be exported.*Relink or replace "voice\.wav"/);
	});

	it("skips unavailable muted imported clips on a silent recording", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const decode = vi.spyOn(processor, "decodeAudioFromUrl").mockResolvedValue(null);
		const clip = { id: "voice", audioPath: "missing.wav", startMs: 0, endMs: 700, volume: 0 };
		await expect(
			processor.renderEditedAudioTrack("silent.mp4", [], [], [clip]),
		).resolves.toBeNull();
		expect(decode).not.toHaveBeenCalledWith("missing.wav");
	});

	it("writes the edited WAV into one exactly sized buffer", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness & {
			renderToWavArrayBufferChunked(prepared: unknown): Promise<ArrayBuffer>;
		};
		const chunkFrames = 48_000;
		const rendered = fakePcmAudioBuffer([
			new Float32Array(chunkFrames),
			new Float32Array(chunkFrames),
		]);
		vi.spyOn(processor, "renderChunked").mockImplementation(
			async (_prepared, _totalSec, onChunk) => {
				await onChunk(rendered, 0, 0);
			},
		);

		const wav = await processor.renderToWavArrayBufferChunked({
			mainBufferEntry: null,
			companionEntries: [],
			regionEntries: [],
			mutedSourceOutputRangesSec: [],
			slices: [],
			outputDurationMs: 1000,
			numChannels: 2,
		} as never);

		const bytes = new Uint8Array(wav);
		const view = new DataView(wav);
		expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe("RIFF");
		expect(String.fromCharCode(...bytes.subarray(8, 12))).toBe("WAVE");
		expect(view.getUint32(40, true)).toBe(chunkFrames * 2 * 2);
		expect(wav.byteLength).toBe(44 + chunkFrames * 2 * 2);
	});

	it("streams the WAV header and PCM with contiguous offsets", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness & {
			renderToWavSink(
				prepared: unknown,
				write: (part: Uint8Array, offset: number) => Promise<void>,
			): Promise<void>;
		};
		const frames = 48_000;
		const rendered = fakePcmAudioBuffer([new Float32Array(frames).fill(0.5)]);
		vi.spyOn(processor, "renderChunked").mockImplementation(
			async (_prepared, _totalSec, onChunk) => {
				await onChunk(rendered, 0, 0);
			},
		);
		const writes: { part: Uint8Array; offset: number }[] = [];
		await processor.renderToWavSink(
			{ outputDurationMs: 1000, numChannels: 1 },
			async (part, offset) => {
				writes.push({ part, offset });
			},
		);
		expect(writes[0].part.byteLength).toBe(44);
		expect(new DataView(writes[0].part.buffer).getUint32(40, true)).toBe(frames * 2);
		let position = 0;
		for (const { offset, part } of writes) {
			expect(offset).toBe(position);
			position += part.byteLength;
		}
		expect(position).toBe(44 + frames * 2);
		expect(new DataView(writes[1].part.buffer).getInt16(0, true)).toBeGreaterThan(16000);
	});

	it("rejects a cancelled chunked render instead of returning a partial WAV", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		vi.spyOn(processor, "prepareOfflineRender").mockResolvedValue({
			mainBufferEntry: null,
			companionEntries: [],
			outputDurationMs: 1000,
			numChannels: 2,
		} as never);
		vi.spyOn(processor, "renderChunked").mockImplementation(async () => processor.cancel());
		await expect(processor.renderEditedAudioTrack("source.mp4")).rejects.toThrow(
			"Export cancelled",
		);
	});
	it("keeps embedded source audio separate from external companion sidecars", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const mainBuffer = { duration: 10, numberOfChannels: 2 } as AudioBuffer;
		const micBuffer = { duration: 9.5, numberOfChannels: 1 } as AudioBuffer;

		const decodeAudioFromUrl = vi
			.spyOn(processor, "decodeAudioFromUrl")
			.mockImplementation(async (url: string) => {
				if (url === "file:///tmp/recording.mp4") {
					return mainBuffer;
				}
				if (url === "/tmp/recording.mic.wav") {
					return micBuffer;
				}
				return null;
			});
		vi.spyOn(processor, "getMediaDurationSec").mockResolvedValue(10);

		const prepared = await processor.prepareOfflineRender(
			"file:///tmp/recording.mp4",
			[],
			[],
			[],
			["/tmp/recording.mp4", "/tmp/recording.mic.wav"],
		);

		expect(prepared.mainBufferEntry?.buffer).toBe(mainBuffer);
		expect(prepared.mainBufferEntry?.gain).toBe(1);
		expect(prepared.companionEntries).toHaveLength(1);
		expect(prepared.companionEntries[0]?.buffer).toBe(micBuffer);
		expect(prepared.companionEntries[0]?.gain).toBe(1);
		expect(decodeAudioFromUrl).toHaveBeenCalledWith("file:///tmp/recording.mp4");
		expect(decodeAudioFromUrl).toHaveBeenCalledWith("/tmp/recording.mic.wav");
		expect(decodeAudioFromUrl).not.toHaveBeenCalledWith("/tmp/recording.mp4");
	});

	it("does not treat a single embedded fallback path as an external sidecar", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const loadAudioFileDemuxer = vi.spyOn(processor, "loadAudioFileDemuxer");
		const renderAndMuxOfflineAudio = vi
			.spyOn(processor, "renderAndMuxOfflineAudio")
			.mockResolvedValue();

		await processor.process(
			null,
			{} as never,
			"file:///tmp/recording.mp4",
			[],
			[],
			undefined,
			[],
			["/tmp/recording.mp4"],
		);

		expect(loadAudioFileDemuxer).not.toHaveBeenCalled();
		expect(renderAndMuxOfflineAudio).not.toHaveBeenCalled();
	});

	it("uses recorded companion start-delay metadata instead of inferring from duration gap", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const mainBuffer = { duration: 600, numberOfChannels: 2 } as AudioBuffer;
		const micBuffer = { duration: 565, numberOfChannels: 1 } as AudioBuffer;

		vi.spyOn(processor, "decodeAudioFromUrl").mockImplementation(async (url: string) => {
			if (url === "file:///tmp/recording.mp4") {
				return mainBuffer;
			}
			if (url === "/tmp/recording.mic.webm") {
				return micBuffer;
			}
			return null;
		});

		const prepared = await processor.prepareOfflineRender(
			"file:///tmp/recording.mp4",
			[],
			[],
			[],
			["/tmp/recording.mic.webm"],
			{ "/tmp/recording.mic.webm": 3_500 },
		);

		expect(prepared.companionEntries[0]?.startDelaySec).toBeCloseTo(3.5);
	});

	it("avoids the single-sidecar fast path when companion timing metadata is present", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const loadAudioFileDemuxer = vi.spyOn(processor, "loadAudioFileDemuxer");
		const renderAndMuxOfflineAudio = vi
			.spyOn(processor, "renderAndMuxOfflineAudio")
			.mockResolvedValue();

		await processor.process(
			null,
			{} as never,
			"file:///tmp/recording.mp4",
			[],
			[],
			undefined,
			[],
			["/tmp/recording.mic.webm"],
			{ "/tmp/recording.mic.webm": 2_000 },
		);

		expect(loadAudioFileDemuxer).not.toHaveBeenCalled();
		expect(renderAndMuxOfflineAudio).toHaveBeenCalled();
	});

	it("avoids the single-sidecar fast path for legacy mac mic sidecars that still need embedded audio", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const loadAudioFileDemuxer = vi.spyOn(processor, "loadAudioFileDemuxer");
		const renderAndMuxOfflineAudio = vi
			.spyOn(processor, "renderAndMuxOfflineAudio")
			.mockResolvedValue();

		await processor.process(
			{} as never,
			{} as never,
			"file:///tmp/recording.mp4",
			[],
			[],
			undefined,
			[],
			["/tmp/recording.mic.m4a"],
		);

		expect(loadAudioFileDemuxer).not.toHaveBeenCalled();
		expect(renderAndMuxOfflineAudio).toHaveBeenCalled();
	});

	it("soft-limits mixed peaks before encoding or WAV conversion", () => {
		const samples = new Float32Array([
			-1.6,
			-0.5,
			Number.NEGATIVE_INFINITY,
			Number.NaN,
			0,
			0.5,
			0.95,
			Number.POSITIVE_INFINITY,
			1.6,
		]);
		const changed = softLimitOfflineMixPeaksInPlace(fakeAudioBuffer([samples]));

		expect(changed).toBe(true);
		expect(samples[0]).toBeGreaterThanOrEqual(-0.986);
		expect(samples[1]).toBe(-0.5);
		expect(samples[2]).toBe(0);
		expect(samples[3]).toBe(0);
		expect(samples[5]).toBe(0.5);
		expect(samples[6]).toBeLessThan(0.95);
		expect(samples[6]).toBeGreaterThan(0.9);
		expect(samples[7]).toBe(0);
		expect(samples[8]).toBeLessThanOrEqual(0.986);
	});

	it("runs the offline mix limiter for every rendered chunk", async () => {
		const processor = new AudioProcessor() as unknown as OfflineRenderTestHarness;
		const renderedSamples = new Float32Array([1.4]);
		const renderedBuffer = fakeAudioBuffer([renderedSamples]);
		const originalOfflineAudioContext = globalThis.OfflineAudioContext;
		(
			globalThis as unknown as { OfflineAudioContext: typeof OfflineAudioContext }
		).OfflineAudioContext = class {
			constructor() {}

			startRendering() {
				return Promise.resolve(renderedBuffer);
			}
		} as unknown as typeof OfflineAudioContext;

		try {
			let observedPeak = Number.POSITIVE_INFINITY;
			await processor.renderChunked(
				{
					mainBufferEntry: null,
					companionEntries: [],
					regionEntries: [],
					mutedSourceOutputRangesSec: [],
					slices: [],
					outputDurationMs: 100,
					numChannels: 1,
				},
				0.1,
				async (rendered) => {
					observedPeak = rendered.getChannelData(0)[0] ?? 0;
				},
			);

			expect(observedPeak).toBeLessThanOrEqual(0.986);
		} finally {
			(
				globalThis as unknown as { OfflineAudioContext: typeof OfflineAudioContext }
			).OfflineAudioContext = originalOfflineAudioContext;
		}
	});
});
