import { expect, it } from "vitest";
import { normalizeWaveformPeaks } from "./normalizeWaveformPeaks";

it("preserves peak positions and clips isolated loud pops on long recordings", () => {
	const peaks = new Float32Array(200_000).fill(0.5);
	peaks[60] = 0.25;
	peaks[80] = 5;
	peaks[100] = 0;
	normalizeWaveformPeaks(peaks);
	expect(peaks[60]).toBe(0.5);
	expect(peaks[80]).toBe(1);
	expect(peaks[100]).toBe(0);
	expect(peaks[199_999]).toBe(1);
});

it("uses the absolute maximum if the 99.5th percentile is silent", () => {
	const peaks = new Float32Array(1000);
	peaks[1] = 0.25;
	peaks[500] = 0.5;
	normalizeWaveformPeaks(peaks);
	expect(peaks[1]).toBe(0.5);
	expect(peaks[500]).toBe(1);
});

it("leaves silent and empty waveforms intact", () => {
	for (const length of [0, 3]) {
		const peaks = new Float32Array(length);
		normalizeWaveformPeaks(peaks);
		expect(peaks).toEqual(new Float32Array(length));
	}
});
