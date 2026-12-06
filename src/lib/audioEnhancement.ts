export interface SpeechEnhancementOptions {
	noiseReductionDb: number;
	highPassHz: number;
	compressionRatio: number;
	gainDb: number;
}

export const DEFAULT_SPEECH_ENHANCEMENT: Readonly<SpeechEnhancementOptions> = {
	noiseReductionDb: 6,
	highPassHz: 65,
	compressionRatio: 1.5,
	gainDb: 0,
};

/** Persist only supported, bounded settings, including projects saved by older versions. */
export function normalizeSpeechEnhancement(value: unknown): SpeechEnhancementOptions {
	const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	function number(key: keyof SpeechEnhancementOptions, min: number, max: number) {
		const candidate = input[key];
		return typeof candidate === "number" && Number.isFinite(candidate)
			? Math.min(max, Math.max(min, candidate))
			: DEFAULT_SPEECH_ENHANCEMENT[key];
	}
	return {
		noiseReductionDb: Math.round(number("noiseReductionDb", 0, 18)),
		highPassHz: Math.round(number("highPassHz", 0, 150)),
		compressionRatio: number("compressionRatio", 1, 4),
		gainDb: number("gainDb", -6, 6),
	};
}

/** Skip disabled stages. Compensate the FFT denoiser's 25 ms latency. */
export function buildSpeechEnhancementFilter(value?: unknown) {
	const options = normalizeSpeechEnhancement(value);
	const filters = ["aresample=48000"];
	if (options.highPassHz > 0) filters.push(`highpass=f=${options.highPassHz}`);
	if (options.noiseReductionDb > 0) {
		filters.push(
			"apad=pad_len=1200",
			`afftdn=nr=${options.noiseReductionDb}:nf=-50:tn=1`,
			"atrim=start_sample=1200",
			"asetpts=PTS-STARTPTS",
		);
	}
	if (options.compressionRatio > 1)
		filters.push(
			`acompressor=threshold=0.18:ratio=${options.compressionRatio}:attack=12:release=120:makeup=1`,
		);
	if (options.gainDb !== 0) filters.push(`volume=${options.gainDb}dB`);
	filters.push("alimiter=limit=0.95:level=0:latency=1");
	return filters.join(",");
}
