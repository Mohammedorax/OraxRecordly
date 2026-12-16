import { normalizeWaveformPeaks } from "./normalizeWaveformPeaks";

// Keep the strongest absolute value across channels without creating a PCM
// copy. Preserve media time when decoded packets have gaps or overlap.
export function accumulatePeaks(
	peaks: Float32Array,
	buffer: AudioBuffer,
	start: number,
	duration: number,
) {
	const scale = peaks.length / duration;
	const first = Math.max(0, Math.floor(start * scale));
	const end = Math.min(peaks.length, Math.ceil((start + buffer.duration) * scale));
	for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
		const samples = buffer.getChannelData(channel);
		for (let i = first; i < end; i++) {
			const left = Math.max(0, Math.floor((i / scale - start) * buffer.sampleRate));
			const right = Math.min(
				samples.length,
				Math.max(left + 1, Math.floor(((i + 1) / scale - start) * buffer.sampleRate)),
			);
			let peak = peaks[i];
			for (let j = left; j < right; j++) peak = Math.max(peak, Math.abs(samples[j]));
			peaks[i] = peak;
		}
	}
}

export async function streamWaveform(
	url: string,
	count: number,
	limit: number,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const { Input, UrlSource, ALL_FORMATS, AudioBufferSink } = await import("mediabunny");
	signal.throwIfAborted();
	const input = new Input({
		source: new UrlSource(url, {
			maxCacheSize: 8 * 1024 ** 2,
			parallelism: 1,
			getRetryDelay: () => null,
		}),
		formats: ALL_FORMATS,
	});
	const dispose = () => input.dispose();
	signal.addEventListener("abort", dispose, { once: true });
	try {
		const audio = await input.getPrimaryAudioTrack();
		if (!audio || !(await audio.canDecode())) throw new Error("No decodable audio");
		const first = await audio.getFirstTimestamp();
		const duration = (await audio.computeDuration()) - first;
		if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid audio duration");
		const peaks = new Float32Array(
			Math.min(limit, Math.max(count, Math.floor(duration * 500))),
		);
		let decoded = false;
		let lastYield = performance.now();
		for await (const { buffer, timestamp } of new AudioBufferSink(audio).buffers()) {
			signal.throwIfAborted();
			accumulatePeaks(peaks, buffer, timestamp - first, duration);
			decoded = true;
			if (performance.now() - lastYield > 12) {
				await new Promise((resolve) => setTimeout(resolve, 0));
				lastYield = performance.now();
			}
		}
		signal.throwIfAborted();
		if (!decoded) throw new Error("No audio samples");
		normalizeWaveformPeaks(peaks);
		return { peaks, durationMs: duration * 1000 };
	} finally {
		signal.removeEventListener("abort", dispose);
		if (!input.disposed) dispose();
	}
}
