import type {
	AnnotationRegion,
	AudioRegion,
	CaptionCue,
	ClipRegion,
	SpeedRegion,
	ZoomRegion,
} from "./types";

export type EditorHistorySnapshot = {
	zoomRegions: ZoomRegion[];
	clipRegions: ClipRegion[];
	speedRegions: SpeedRegion[];
	annotationRegions: AnnotationRegion[];
	audioRegions: AudioRegion[];
	autoCaptions: CaptionCue[];
	selectedZoomId: string | null;
	selectedClipId: string | null;
	selectedAnnotationId: string | null;
	selectedAudioId: string | null;
};

export type EditorHistoryStack = {
	past: EditorHistorySnapshot[];
	current: EditorHistorySnapshot | null;
	future: EditorHistorySnapshot[];
};

export type EditorHistoryRecordResult = "initialized" | "applied" | "recorded" | "unchanged";

export const MAX_EDITOR_HISTORY_ENTRIES = 100;
export const MAX_EDITOR_HISTORY_BYTES = 64 * 1024 * 1024;

// Snapshots are immutable. Count their shared region arrays and objects on the
// first reference only. The live state must remain available even if oversized.
// This is a conservative payload estimate, not a V8 heap measurement.
class HistoryBudget {
	private readonly refs = new WeakMap<object, number>();
	bytes = 0;

	adjust(value: unknown, delta: 1 | -1): void {
		if (!isComparableObject(value)) {
			this.bytes += delta * (typeof value === "string" ? 16 + 2 * value.length : 8);
			return;
		}
		const count = this.refs.get(value) ?? 0;
		if (delta < 0 && count === 0) return;
		this.refs.set(value, count + delta);
		if (delta > 0 ? count > 0 : count > 1) return;
		this.bytes += delta * 32;
		if (Array.isArray(value)) {
			this.bytes += delta * 8 * value.length;
			for (const item of value) this.adjust(item, delta);
		} else {
			for (const key of Object.keys(value)) {
				this.bytes += delta * (8 + key.length * 2);
				this.adjust(value[key], delta);
			}
		}
	}
}

const budgets = new WeakMap<EditorHistoryStack, HistoryBudget>();

function getBudget(stack: EditorHistoryStack) {
	let budget = budgets.get(stack);
	if (!budget) {
		budget = new HistoryBudget();
		for (const item of [...stack.past, ...stack.future]) budget.adjust(item, 1);
		budgets.set(stack, budget);
	}
	return budget;
}

function retain(
	budget: HistoryBudget,
	entries: EditorHistorySnapshot[],
	snapshot: EditorHistorySnapshot,
	maxEntries = MAX_EDITOR_HISTORY_ENTRIES,
	maxBytes = MAX_EDITOR_HISTORY_BYTES,
) {
	entries.push(snapshot);
	budget.adjust(snapshot, 1);
	while (entries.length && (entries.length > maxEntries || budget.bytes > maxBytes)) {
		const oldest = entries.shift();
		if (oldest) budget.adjust(oldest, -1);
	}
}

export function createEditorHistoryStack(): EditorHistoryStack {
	return {
		past: [],
		current: null,
		future: [],
	};
}

export function resetEditorHistoryStack(stack: EditorHistoryStack): void {
	budgets.delete(stack);
	stack.past = [];
	stack.current = null;
	stack.future = [];
}

export function cloneEditorHistorySnapshot(snapshot: EditorHistorySnapshot): EditorHistorySnapshot {
	return globalThis.structuredClone(snapshot);
}

function isComparableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function areDeepEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) {
		return true;
	}

	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
			return false;
		}

		return left.every((value, index) => areDeepEqual(value, right[index]));
	}

	if (!isComparableObject(left) || !isComparableObject(right)) {
		return false;
	}

	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) {
		return false;
	}

	return leftKeys.every((key) => key in right && areDeepEqual(left[key], right[key]));
}

export function areEditorHistorySnapshotsEqual(
	left: EditorHistorySnapshot,
	right: EditorHistorySnapshot,
): boolean {
	return areDeepEqual(left, right);
}

/**
 * Record a snapshot in the undo stack.
 *
 * Callers must hand over a freshly built snapshot whose arrays/objects are
 * treated as immutable (every editor state setter replaces arrays instead of
 * mutating them). The stack therefore takes ownership of the object instead of
 * deep-cloning it: entries share unchanged region arrays, so a 100-deep history
 * no longer retains 100 full copies of e.g. every caption cue. Stored snapshots
 * are never mutated by this module — undo/redo copy on the way out.
 */
export function recordEditorHistorySnapshot(
	stack: EditorHistoryStack,
	snapshot: EditorHistorySnapshot,
	options: {
		applyingHistory?: boolean;
		maxEntries?: number;
		maxBytes?: number;
	} = {},
): EditorHistoryRecordResult {
	if (!stack.current) {
		stack.current = snapshot;
		return "initialized";
	}

	if (options.applyingHistory) {
		stack.current = snapshot;
		return "applied";
	}

	if (areEditorHistorySnapshotsEqual(stack.current, snapshot)) {
		return "unchanged";
	}

	// `stack.current` is immutable and stops being the live entry the moment the
	// new snapshot replaces it, so it can be retained here without a copy.
	const budget = getBudget(stack);
	for (const entry of stack.future) budget.adjust(entry, -1);
	retain(budget, stack.past, stack.current, options.maxEntries, options.maxBytes);

	stack.current = snapshot;
	stack.future = [];
	return "recorded";
}

function moveEditorHistory(
	stack: EditorHistoryStack,
	fallbackCurrent: EditorHistorySnapshot,
	direction: "undo" | "redo",
): EditorHistorySnapshot | null {
	const from = direction === "undo" ? stack.past : stack.future;
	const to = direction === "undo" ? stack.future : stack.past;
	if (!from.length) return null;
	const current = stack.current ?? cloneEditorHistorySnapshot(fallbackCurrent);
	const budget = getBudget(stack);
	const target = from.pop();
	if (!target) return null;

	budget.adjust(target, -1);
	retain(budget, to, current);
	stack.current = target;
	return target;
}

export function undoEditorHistoryStack(
	stack: EditorHistoryStack,
	fallbackCurrent: EditorHistorySnapshot,
): EditorHistorySnapshot | null {
	const previous = moveEditorHistory(stack, fallbackCurrent, "undo");
	return previous ? cloneEditorHistorySnapshot(previous) : null;
}

export function redoEditorHistoryStack(
	stack: EditorHistoryStack,
	fallbackCurrent: EditorHistorySnapshot,
): EditorHistorySnapshot | null {
	const next = moveEditorHistory(stack, fallbackCurrent, "redo");
	return next ? cloneEditorHistorySnapshot(next) : null;
}

/**
 * For the immutable React editor only. Keep the captions already on screen when
 * both snapshots share that exact array. A pending edit, changed caption track,
 * or stale render takes the full copy path. Other fields stay isolated.
 */
export function restoreLiveEditorHistory(
	stack: EditorHistoryStack,
	live: EditorHistorySnapshot,
	direction: "undo" | "redo",
): EditorHistorySnapshot | null {
	const current = stack.current;
	const target = moveEditorHistory(stack, live, direction);
	if (!target) return null;
	if (current?.autoCaptions !== live.autoCaptions || target.autoCaptions !== live.autoCaptions)
		return cloneEditorHistorySnapshot(target);
	const restored = cloneEditorHistorySnapshot({ ...target, autoCaptions: [] });
	restored.autoCaptions = live.autoCaptions;
	return restored;
}
