/** Scale in the worker before transferring the peaks in their original timeline order. */
export function normalizeWaveformPeaks(peaks: Float32Array): void {
	if (!peaks.length) return;
	// Typed arrays sort numerically without boxing the values. Ignore the loudest
	// 0.5% of peaks unless that would erase a sparse recording's only sound.
	const sorted = peaks.slice().sort();
	const max = sorted[Math.floor(sorted.length * 0.995)] || sorted[sorted.length - 1];
	if (max > 0) {
		for (let i = 0; i < peaks.length; i++) {
			peaks[i] = Math.min(1, peaks[i] / max);
		}
	}
}
