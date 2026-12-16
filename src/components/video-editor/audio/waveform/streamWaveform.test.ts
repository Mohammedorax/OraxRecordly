import { expect, it } from "vitest";
import { accumulatePeaks, streamWaveform } from "./streamWaveform";

function packet(...channels: number[][]) {
	return {
		duration: channels[0].length / 4,
		sampleRate: 4,
		numberOfChannels: channels.length,
		getChannelData: (index: number) => Float32Array.from(channels[index]),
	} as AudioBuffer;
}

it("merges both channels without retaining samples or collapsing gaps", () => {
	const peaks = new Float32Array(6);
	accumulatePeaks(peaks, packet([0.25, -0.5, 0, 0], [0, -1, 0.5, 0]), 0, 3);
	accumulatePeaks(peaks, packet([0, 0.25, 0, -0.75]), 2, 3);
	expect([...peaks]).toEqual([1, 0.5, 0, 0, 0.25, 0.75]);
});
it("preserves the larger peak across packet boundaries", () => {
	const peaks = new Float32Array(2);
	accumulatePeaks(peaks, packet([1, 0]), 0, 2);
	accumulatePeaks(peaks, packet([0.25, 0.5, 0.75, 0]), 0.5, 2);
	expect([...peaks]).toEqual([1, 0.75]);
});
it("aborts before opening a decoder", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(
		streamWaveform("http://127.0.0.1/audio", 10, 100, controller.signal),
	).rejects.toMatchObject({ name: "AbortError" });
});
