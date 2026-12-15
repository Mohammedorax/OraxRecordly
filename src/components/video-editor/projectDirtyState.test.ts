import { describe, expect, it } from "vitest";

import { hasUnsavedProjectChanges, projectBaselineAtDuration } from "./projectDirtyState";
import type { EditorProjectData } from "./projectPersistence";

function createProjectData(overrides: Partial<EditorProjectData> = {}): EditorProjectData {
	return {
		version: 1,
		projectId: "project-1",
		videoPath: "file:///recording.mp4",
		editor: {
			wallpaper: "#ffffff",
			zoomRegions: [],
			trimRegions: [],
			clipRegions: [],
			speedRegions: [],
			annotationRegions: [],
			audioRegions: [],
			autoCaptions: [],
		},
		...overrides,
	};
}

describe("projectBaselineAtDuration", () => {
	it("distinguishes absent legacy footage from explicit empty footage", () => {
		const old = createProjectData();
		delete old.editor.clipRegions;
		const empty = createProjectData();
		expect(projectBaselineAtDuration(old, 0)).toEqual(empty);
		expect(projectBaselineAtDuration(empty, 6)).toEqual(empty);
		const hydrated = projectBaselineAtDuration(old, 6)!;
		expect(hydrated.editor.clipRegions).toEqual([
			{ id: "clip-1", startMs: 0, endMs: 6000, speed: 1 },
		]);
		expect(hasUnsavedProjectChanges(empty, hydrated)).toBe(true);
		expect(old.editor.clipRegions).toBeUndefined();
	});
	it("keeps edits made before metadata arrived dirty", () => {
		const old = createProjectData();
		delete old.editor.clipRegions;
		const hydrated = projectBaselineAtDuration(old, 6)!;
		const edited = { ...hydrated, editor: { ...hydrated.editor, shadowIntensity: 0.8 } };
		expect(hasUnsavedProjectChanges(edited, hydrated)).toBe(true);
		expect(
			hasUnsavedProjectChanges(
				{
					...hydrated,
					editor: {
						...hydrated.editor,
						clipRegions: [{ id: "clip-1", startMs: 0, endMs: 5900, speed: 1 }],
					},
				},
				hydrated,
			),
		).toBe(true);
	});
	it("rebuilds the legacy timeline and keeps the derived trim ids consistent", () => {
		const old = createProjectData();
		delete old.editor.clipRegions;
		old.editor.trimRegions = [{ id: "old-gap", startMs: 1000, endMs: 2000 }];
		const hydrated = projectBaselineAtDuration(old, 6)!;
		expect(hydrated.editor.clipRegions?.[1]).toMatchObject({
			startMs: 1000,
			sourceStartMs: 2000,
			endMs: 5000,
		});
		expect(hydrated.editor.trimRegions).toEqual([
			{ id: "trim-gap-1", startMs: 1000, endMs: 2000 },
		]);
		expect(projectBaselineAtDuration(hydrated, 6)).toEqual(hydrated);
	});
});

describe("hasUnsavedProjectChanges", () => {
	it("does not report changes before a project snapshot exists", () => {
		expect(hasUnsavedProjectChanges(null, createProjectData())).toBe(false);
	});

	it("reports changes when there is no saved baseline", () => {
		expect(hasUnsavedProjectChanges(createProjectData(), null)).toBe(true);
	});

	it("treats deeply equal snapshots as unchanged", () => {
		expect(hasUnsavedProjectChanges(createProjectData(), createProjectData())).toBe(false);
	});

	it("detects nested editor changes", () => {
		const current = createProjectData({
			editor: {
				...createProjectData().editor,
				zoomRegions: [
					{
						id: "zoom-1",
						startMs: 100,
						endMs: 500,
						focus: { cx: 0.4, cy: 0.6 },
						depth: 2,
					},
				],
			},
		});

		expect(hasUnsavedProjectChanges(current, createProjectData())).toBe(true);
	});

	it("detects array length changes", () => {
		const current = createProjectData({
			editor: {
				...createProjectData().editor,
				autoCaptions: [{ id: "caption-1", startMs: 0, endMs: 1_000, text: "hello" }],
			},
		});

		expect(hasUnsavedProjectChanges(current, createProjectData())).toBe(true);
	});

	it("detects nested presentation changes", () => {
		const saved = createProjectData({
			editor: {
				...createProjectData().editor,
				padding: { top: 20, bottom: 20, left: 20, right: 20, linked: true },
			},
		});
		const current = createProjectData({
			editor: {
				...createProjectData().editor,
				padding: { top: 36, bottom: 20, left: 20, right: 20, linked: true },
			},
		});

		expect(hasUnsavedProjectChanges(current, saved)).toBe(true);
	});
});
