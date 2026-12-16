import type { ExportSettings } from "@/lib/exporter/types";

export const MAX_EXPORT_VARIANTS = 8;
export type ExportAction = "add" | "run";
export const EXPORT_QUEUE_KEY = "editor.exportQueues.v1";
const MAX_PROJECTS = 24;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Never persist paths, filenames, captions, media handles or untrusted project IDs.
// A source without a saved ID keeps its existing in-memory queue only.
export function savedQueueId(id: unknown): string | null {
	return typeof id === "string" && UUID.test(id) ? id.toLowerCase() : null;
}

function oneOf<T extends string | number>(input: unknown, values: readonly T[]) {
	return values.find((value) => value === input);
}

function cleanVariant(value: unknown): ExportSettings | null {
	const input = value as Partial<ExportSettings> | null;
	if (input?.format === "mp4") {
		const quality = oneOf(input.quality, ["medium", "good", "high", "source"] as const);
		const encodingMode = oneOf(input.encodingMode, ["fast", "balanced", "quality"] as const);
		const mp4FrameRate = oneOf(input.mp4FrameRate, [24, 30, 60] as const);
		const backendPreference = oneOf(input.backendPreference, [
			"auto",
			"webcodecs",
			"breeze",
		] as const);
		const pipelineModel = oneOf(input.pipelineModel, ["modern", "legacy"] as const);
		if (!quality || !encodingMode || !mp4FrameRate || !backendPreference || !pipelineModel)
			return null;
		return {
			format: "mp4",
			includeCaptionSidecar: input.includeCaptionSidecar === true,
			showRecordingLabel: input.showRecordingLabel === true,
			alwaysAskExportLocation: true,
			encodingMode,
			mp4FrameRate,
			backendPreference,
			pipelineModel,
			quality,
		};
	}
	if (input?.format !== "gif" || !input.gifConfig) return null;
	const { width, height, loop } = input.gifConfig;
	const sizePreset = oneOf(input.gifConfig.sizePreset, ["original", "large", "medium"] as const);
	const frameRate = oneOf(input.gifConfig.frameRate, [15, 20, 25, 30] as const);
	if (
		!sizePreset ||
		!frameRate ||
		typeof loop !== "boolean" ||
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		width < 1 ||
		height < 1 ||
		width > 8192 ||
		height > 8192 ||
		width * height > 8192 * 4320
	)
		return null;
	return {
		format: "gif",
		includeCaptionSidecar: false,
		showRecordingLabel: false,
		alwaysAskExportLocation: true,
		gifConfig: { frameRate, loop, sizePreset, width, height },
	};
}

export function restoreProjectQueues(value: unknown): ReadonlyMap<string, ExportSettings[]> {
	const result = new Map<string, ExportSettings[]>();
	if (!Array.isArray(value)) return result;
	for (const entry of value.slice(-MAX_PROJECTS)) {
		if (!Array.isArray(entry) || !Array.isArray(entry[1])) continue;
		const id = savedQueueId(entry[0]);
		if (!id) continue;
		const jobs = entry[1]
			.slice(0, MAX_EXPORT_VARIANTS)
			.map(cleanVariant)
			.filter((item): item is ExportSettings => item !== null);
		if (jobs.length) result.set(id, jobs);
	}
	return result;
}

export function serializeProjectQueues(queues: ReadonlyMap<string, ExportSettings[]>) {
	return Array.from(
		restoreProjectQueues(Array.from(queues).filter(([key]) => savedQueueId(key))),
	);
}

// Delayed completions apply to the initiating project even if another
// project has since opened. Keep recently changed projects last.
export function updateProjectQueue(
	queues: ReadonlyMap<string, ExportSettings[]>,
	key: string,
	change: ExportSettings[] | ((current: ExportSettings[]) => ExportSettings[]),
) {
	const current = queues.get(key) ?? [];
	const next = typeof change === "function" ? change(current) : change;
	if (next === current || (!next.length && !queues.has(key))) return queues;
	const result = new Map(queues);
	result.delete(key);
	if (next.length) result.set(key, next);
	return result;
}

export function addExportVariant(queue: ExportSettings[], settings: ExportSettings) {
	if (queue.length >= MAX_EXPORT_VARIANTS) return queue;
	const key = JSON.stringify(settings);
	if (queue.some((job) => JSON.stringify(job) === key)) return queue;
	return [...queue, structuredClone(settings)];
}

/** Only export settings are queued. Never retain video elements, blobs, or the
 * editor state between runs. A modified project requires an explicit restart. */
export async function runExportVariants(
	jobs: readonly ExportSettings[],
	run: (settings: ExportSettings) => Promise<"saved" | "pending" | "stopped">,
	canContinue: () => boolean,
	onRendered: (job: ExportSettings) => void,
) {
	for (const job of jobs) {
		if (!canContinue()) return "changed";
		const result = await run(job);
		if (result === "stopped") return "stopped";
		// A pending save owns the complete render, and is retried independently.
		onRendered(job);
		if (result === "pending") return "pending";
	}
	return "complete";
}
