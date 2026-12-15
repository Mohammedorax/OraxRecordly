import type { ExportSettings } from "@/lib/exporter/types";

export const MAX_EXPORT_VARIANTS = 8;
export type ExportAction = "add" | "run";

// Store only options in this editor session. No frame buffers, output handles
// or project snapshots survive a switch. Delayed completions apply to the
// initiating project even if another project has since opened.
export function updateProjectQueue(
	queues: ReadonlyMap<string, ExportSettings[]>,
	key: string,
	change: ExportSettings[] | ((current: ExportSettings[]) => ExportSettings[]),
) {
	const current = queues.get(key) ?? [];
	const next = typeof change === "function" ? change(current) : change;
	if (next === current || (!next.length && !queues.has(key))) return queues;
	const result = new Map(queues);
	if (next.length) result.set(key, next);
	else result.delete(key);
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
