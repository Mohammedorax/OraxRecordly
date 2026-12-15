import { closeClipGaps, rippleRegionAnchors, rippleRegions } from "./clipSequence";
import type { EditorProjectData } from "./projectPersistence";
import { clipsToTrims, trimsToClips } from "./types";

// Reconstruct the timeline the editor would have shown with no user edits.
// Never copy live state into the baseline: users may edit before metadata arrives.
export function projectBaselineAtDuration(
	saved: EditorProjectData | null,
	duration: number,
): EditorProjectData | null {
	if (!saved) return null;
	const editor = saved.editor;
	const total = Math.round(duration * 1000);
	const ready = Number.isFinite(total) && total > 0;
	if (Array.isArray(editor.clipRegions)) {
		if (!ready || !editor.clipRegions.length) return saved;
		return {
			...saved,
			editor: { ...editor, trimRegions: clipsToTrims(editor.clipRegions, total) },
		};
	}
	if (!ready) return { ...saved, editor: { ...editor, clipRegions: [] } };

	const trims = editor.trimRegions ?? [];
	const original = trimsToClips(trims, total);
	const clips = closeClipGaps(original);
	return {
		...saved,
		editor: {
			...editor,
			clipRegions: clips,
			trimRegions: clips.length ? clipsToTrims(clips, total) : trims,
			...(trims.length
				? {
						zoomRegions: rippleRegions(editor.zoomRegions ?? [], original, clips),
						annotationRegions: rippleRegions(
							editor.annotationRegions ?? [],
							original,
							clips,
						),
						audioRegions: rippleRegionAnchors(
							editor.audioRegions ?? [],
							original,
							clips,
						),
					}
				: {}),
		},
	};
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

		for (let index = 0; index < left.length; index += 1) {
			if (!areDeepEqual(left[index], right[index])) {
				return false;
			}
		}

		return true;
	}

	if (!isComparableObject(left) || !isComparableObject(right)) {
		return false;
	}

	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) {
		return false;
	}

	for (const key of leftKeys) {
		if (!(key in right) || !areDeepEqual(left[key], right[key])) {
			return false;
		}
	}

	return true;
}

export function hasUnsavedProjectChanges(
	currentProjectSnapshot: EditorProjectData | null,
	lastSavedSnapshot: EditorProjectData | null,
): boolean {
	return Boolean(
		currentProjectSnapshot &&
			(!lastSavedSnapshot || !areDeepEqual(currentProjectSnapshot, lastSavedSnapshot)),
	);
}
