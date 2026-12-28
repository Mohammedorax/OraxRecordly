import type { ChildProcess } from "node:child_process";
import os from "node:os";

const previews = new Map<symbol, ((busy: boolean) => void) | undefined>();
const MAX_HEALTH_GAP_MS = 1500;
const smoothPlayback = new Map<symbol, { since: number; last: number }>();
const workers = new Set<(playing: boolean) => void>();
const speculative = new Set<AbortController>();
let startMonitor:
	| ((update: (busy: boolean, load?: number) => void) => (() => void) | undefined)
	| undefined;
let stopMonitor: (() => void) | undefined;
let decodeBusy = false;
let yieldToDecoder = false;
let limitNextChunkUntil = 0;

export function configureDecodeMonitor(start: typeof startMonitor) {
	startMonitor = start;
}

export function limitExportDecode() {
	return decodeBusy || performance.now() < limitNextChunkUntil;
}

// A busy GPU can still deliver every frame. Relax the CPU penalty only
// after sustained real-time playback in every active editor. The existing
// sensor heartbeat also expires reports from a stalled renderer.
function refreshPriority(now = performance.now()) {
	let backOff = false;
	if (decodeBusy) {
		for (const owner of previews.keys()) {
			const sample = smoothPlayback.get(owner);
			if (
				!sample ||
				now - sample.last > MAX_HEALTH_GAP_MS ||
				sample.last - sample.since < 2000
			) {
				backOff = true;
				break;
			}
		}
	}
	if (backOff === yieldToDecoder) return;
	yieldToDecoder = backOff;
	for (const update of workers) update(hasLargePreview());
}

export function reportPreviewHealth(owner: symbol, healthy: boolean) {
	if (!decodeBusy || !previews.has(owner)) return;
	const now = performance.now();
	const prior = smoothPlayback.get(owner);
	if (!healthy) smoothPlayback.delete(owner);
	else if (!prior || now - prior.last > MAX_HEALTH_GAP_MS) {
		smoothPlayback.set(owner, { since: now, last: now });
	} else prior.last = now;
	refreshPriority(now);
}

let saturatedSince: number | undefined;
let lastHigh = -Infinity;

function updatePressure(busy: boolean, load?: number) {
	const now = performance.now();
	if (busy && load !== undefined && load >= 85 && load <= 100) {
		if (now - lastHigh > 2500) saturatedSince = now;
		lastHigh = now;
	} else {
		saturatedSince = undefined;
		lastHigh = -Infinity;
	}

	if (busy !== decodeBusy) {
		decodeBusy = busy;
		smoothPlayback.clear();
		for (const notify of previews.values()) notify?.(busy);
	}
	refreshPriority();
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
		smoothPlayback.delete(owner);
		if (decodeBusy) listener?.(false);
	}
	if (previous !== hasLargePreview()) {
		syncMonitor();
		for (const update of workers) update(hasLargePreview());
	} else if (decodeBusy) refreshPriority();
}

// Thread counts are fixed when a codec opens. On Windows we can also yield
// mid-encode without restarting the process or breaking the frame sequence.
// Unix nice changes may require privileges to undo, so keep those untouched.
export function followPreviewPriority(child: ChildProcess, encoder: "cpu" | "qsv" = "cpu") {
	const pid = child.pid;
	if (!pid || pid <= 0) return;

	const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL, PRIORITY_LOW } = os.constants.priority;
	let applied: number = PRIORITY_NORMAL;
	const update = (playing: boolean) => {
		// An idle-class QSV feeder can starve while it holds shared video surfaces.
		// Pace hardware input at the chunk boundary and keep its submission thread runnable.
		const target = !playing
			? PRIORITY_NORMAL
			: yieldToDecoder && encoder === "cpu"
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

// A busy decoder alone is not evidence that QSV has stopped. Require
// prolonged pressure AND near-zero throughput, or no progress at all.
export class QuickSyncProgress {
	private frame = 0;
	private advancedAt = performance.now();
	private windowStart = this.advancedAt;
	private baseline = 0;
	private done = false;

	line(value: string) {
		if (value === "progress=end") this.done = true;
		const match = /^frame=\s*(\d+)$/.exec(value);
		if (!match) return;
		const next = Number(match[1]);
		if (Number.isSafeInteger(next) && next > this.frame) {
			this.frame = next;
			this.advancedAt = performance.now();
		}
	}

	stalled() {
		if (this.done) return false;
		const now = performance.now();
		if (now - this.advancedAt >= 30000) return true;
		const elapsed = now - this.windowStart;
		if (saturatedSince === undefined || now - lastHigh > 2500 || !hasLargePreview()) {
			this.baseline = this.frame;
			this.windowStart = now;
			return false;
		}
		if (elapsed < 15000 || now - saturatedSince < 15000) return false;
		const starved = (this.frame - this.baseline) * 1000 < 2 * elapsed;
		this.baseline = this.frame;
		this.windowStart = now;
		return starved;
	}
}
