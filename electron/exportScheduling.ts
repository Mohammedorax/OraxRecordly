import type { ChildProcess } from "node:child_process";
import os from "node:os";

const previews = new Map<symbol, ((busy: boolean) => void) | undefined>();
const workers = new Set<(playing: boolean) => void>();
const speculative = new Set<AbortController>();
let startMonitor: ((update: (busy: boolean) => void) => (() => void) | undefined) | undefined;
let stopMonitor: (() => void) | undefined;
let decodeBusy = false;
let limitNextChunkUntil = 0;

export function configureDecodeMonitor(start: typeof startMonitor) {
	startMonitor = start;
}

export function limitExportDecode() {
	return decodeBusy || performance.now() < limitNextChunkUntil;
}

function updatePressure(busy: boolean) {
	if (busy === decodeBusy) return;
	decodeBusy = busy;
	for (const notify of previews.values()) notify?.(busy);
	for (const update of workers) update(hasLargePreview());
}

function syncMonitor() {
	if (!hasLargePreview() || !workers.size) {
		// A segmented export releases one worker before building the next
		// command. Carry pressure only across that short handoff.
		limitNextChunkUntil = decodeBusy && hasLargePreview() ? performance.now() + 3000 : 0;
		stopMonitor?.();
		stopMonitor = undefined;
		updatePressure(false);
	} else if (!stopMonitor && startMonitor) {
		limitNextChunkUntil = 0;
		try {
			stopMonitor = startMonitor(updatePressure);
		} catch {
			// Unsupported metric or helper. Retain the normal preview budget.
			updatePressure(false);
		}
	}
}

/** Only in-flight automatic conversions yield. Ready files and explicitly
 * selected preview qualities retain their normal ownership and lifetime. */
export function watchAdaptiveConversion(controller: AbortController) {
	if (workers.size) controller.abort();
	else speculative.add(controller);
	return () => speculative.delete(controller);
}
let sampling: Promise<boolean> | undefined;

function cpuTotals() {
	let idle = 0;
	let total = 0;
	for (const { times } of os.cpus()) {
		idle += times.idle;
		total += times.idle + times.user + times.nice + times.sys + times.irq;
	}
	return { idle, total };
}

// The decoder already reported sustained loss. Avoid launching another
// transcoder while the CPU encoder is active or system headroom is scarce.
// Share a short on-demand measurement rather than polling every editor.
export async function canPrepareAdaptivePreview() {
	if (!hasLargePreview() || workers.size) return false;
	if (!sampling) {
		const before = cpuTotals();
		sampling = new Promise<void>((resolve) => setTimeout(resolve, 300))
			.then(() => {
				const after = cpuTotals();
				const total = after.total - before.total;
				const idle = after.idle - before.idle;
				return total > 0 && idle <= total && idle >= total * 0.2;
			})
			.finally(() => {
				sampling = undefined;
			});
	}
	const available = await sampling;
	return available && hasLargePreview() && !workers.size && os.freemem() >= 768 * 1024 ** 2;
}

export function hasLargePreview() {
	return previews.size > 0;
}

export function setLargePreview(owner: symbol, playing: boolean, notify?: (busy: boolean) => void) {
	const previous = hasLargePreview();
	if (playing) {
		previews.set(owner, notify);
		if (decodeBusy) notify?.(true);
	} else {
		const listener = previews.get(owner);
		previews.delete(owner);
		if (decodeBusy) listener?.(false);
	}
	if (previous !== hasLargePreview()) {
		syncMonitor();
		for (const update of workers) update(hasLargePreview());
	}
}

// Thread counts are fixed when a codec opens. On Windows we can also yield
// mid-encode without restarting the process or breaking the frame sequence.
// Unix nice changes may require privileges to undo, so keep those untouched.
export function followPreviewPriority(child: ChildProcess) {
	const pid = child.pid;
	if (!pid || pid <= 0) return;

	const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL, PRIORITY_LOW } = os.constants.priority;
	let applied: number = PRIORITY_NORMAL;
	const update = (playing: boolean) => {
		const target = !playing
			? PRIORITY_NORMAL
			: decodeBusy
				? PRIORITY_LOW
				: PRIORITY_BELOW_NORMAL;
		if (
			process.platform !== "win32" ||
			target === applied ||
			child.exitCode != null ||
			child.signalCode != null ||
			child.killed
		)
			return;
		try {
			// Do not override an existing non-default policy or an external change.
			if (os.getPriority(pid) !== applied) return;
			os.setPriority(pid, target);
			applied = target;
		} catch (error) {
			console.warn("[export] Unable to adjust encoder priority", error);
		}
	};
	const release = () => {
		if (workers.delete(update)) syncMonitor();
	};
	child.once("exit", release);
	child.once("close", release);
	workers.add(update);
	syncMonitor();
	for (const controller of speculative) controller.abort();
	update(hasLargePreview());
}
