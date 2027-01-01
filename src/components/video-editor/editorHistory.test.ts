import { describe, expect, it, vi } from "vitest";

import {
	areEditorHistorySnapshotsEqual,
	cloneEditorHistorySnapshot,
	createEditorHistoryStack,
	type EditorHistorySnapshot,
	recordEditorHistorySnapshot,
	redoEditorHistoryStack,
	resetEditorHistoryStack,
	restoreLiveEditorHistory,
	undoEditorHistoryStack,
} from "./editorHistory";

function createSnapshot(id: string | null): EditorHistorySnapshot {
	return {
		zoomRegions: [],
		clipRegions: [],
		speedRegions: [],
		annotationRegions: [],
		audioRegions: [],
		autoCaptions: [],
		selectedZoomId: id,
		selectedClipId: id ? `clip-${id}` : null,
		selectedAnnotationId: null,
		selectedAudioId: null,
	};
}

describe("editorHistory", () => {
	it("retains shared payloads once and removes the oldest distinct payload first", () => {
		const stack = createEditorHistoryStack();
		const first = createSnapshot("1");
		first.autoCaptions = [
			{ text: "x".repeat(4000) } as EditorHistorySnapshot["autoCaptions"][number],
		];
		const second = { ...first, selectedClipId: "2" };
		const third = {
			...first,
			selectedClipId: "3",
			autoCaptions: structuredClone(first.autoCaptions),
		};
		for (const snapshot of [first, second, third])
			recordEditorHistorySnapshot(stack, snapshot, { maxBytes: 12000 });
		expect(stack.past).toEqual([first, second]);
		recordEditorHistorySnapshot(stack, createSnapshot("4"), { maxBytes: 12000 });
		expect(stack.past).toEqual([third]);
	});
	it("does not drop the active edit or leak mutations through undo and redo", () => {
		const stack = createEditorHistoryStack();
		const first = createSnapshot("1");
		const second = createSnapshot("2");
		recordEditorHistorySnapshot(stack, first);
		recordEditorHistorySnapshot(stack, second);
		const undone = undoEditorHistoryStack(stack, second);
		if (!undone) throw new Error("expected undo");
		undone.selectedClipId = "external";
		redoEditorHistoryStack(stack, undone);
		expect(stack.past[0].selectedClipId).toBe("clip-1");
		const last = createSnapshot("3");
		recordEditorHistorySnapshot(stack, last, { maxBytes: 1 });
		expect(stack.current).toBe(last);
		expect(stack.past).toEqual([]);
	});
	it("initializes without adding undo history", () => {
		const stack = createEditorHistoryStack();
		const snapshot = createSnapshot("first");

		expect(recordEditorHistorySnapshot(stack, snapshot)).toBe("initialized");

		expect(stack.current).toEqual(snapshot);
		expect(stack.past).toEqual([]);
		expect(stack.future).toEqual([]);
	});

	it("does not record unchanged snapshots", () => {
		const stack = createEditorHistoryStack();
		const snapshot = createSnapshot("same");

		recordEditorHistorySnapshot(stack, snapshot);
		expect(recordEditorHistorySnapshot(stack, createSnapshot("same"))).toBe("unchanged");

		expect(stack.past).toEqual([]);
		expect(stack.future).toEqual([]);
	});

	it("does not clone or consume a history slot for an identical snapshot", () => {
		const stack = createEditorHistoryStack();

		recordEditorHistorySnapshot(stack, createSnapshot("same"));

		const cloneSpy = vi.spyOn(globalThis, "structuredClone");
		try {
			expect(recordEditorHistorySnapshot(stack, createSnapshot("same"))).toBe("unchanged");
			expect(cloneSpy).not.toHaveBeenCalled();
		} finally {
			cloneSpy.mockRestore();
		}

		expect(stack.past).toEqual([]);
		expect(stack.future).toEqual([]);
	});

	it("takes ownership of fresh snapshots instead of deep cloning them", () => {
		const stack = createEditorHistoryStack();
		const first = createSnapshot("first");
		const second = createSnapshot("second");

		expect(recordEditorHistorySnapshot(stack, first)).toBe("initialized");
		expect(stack.current).toBe(first);

		expect(recordEditorHistorySnapshot(stack, second)).toBe("recorded");
		expect(stack.current).toBe(second);
		expect(stack.past[0]).toBe(first);
	});

	it("records changes and clears redo history", () => {
		const stack = createEditorHistoryStack();

		recordEditorHistorySnapshot(stack, createSnapshot("first"));
		recordEditorHistorySnapshot(stack, createSnapshot("second"));
		stack.future.push(createSnapshot("future"));

		expect(recordEditorHistorySnapshot(stack, createSnapshot("third"))).toBe("recorded");

		expect(stack.past.map((snapshot) => snapshot.selectedZoomId)).toEqual(["first", "second"]);
		expect(stack.current?.selectedZoomId).toBe("third");
		expect(stack.future).toEqual([]);
	});

	it("moves snapshots through undo and redo stacks", () => {
		const stack = createEditorHistoryStack();
		const first = createSnapshot("first");
		const second = createSnapshot("second");

		recordEditorHistorySnapshot(stack, first);
		recordEditorHistorySnapshot(stack, second);

		expect(undoEditorHistoryStack(stack, second)?.selectedZoomId).toBe("first");
		expect(stack.current?.selectedZoomId).toBe("first");
		expect(stack.future.map((snapshot) => snapshot.selectedZoomId)).toEqual(["second"]);

		expect(redoEditorHistoryStack(stack, first)?.selectedZoomId).toBe("second");
		expect(stack.current?.selectedZoomId).toBe("second");
		expect(stack.past.map((snapshot) => snapshot.selectedZoomId)).toEqual(["first"]);
	});

	it("updates the current snapshot while applying history without recording a new entry", () => {
		const stack = createEditorHistoryStack();

		recordEditorHistorySnapshot(stack, createSnapshot("first"));
		expect(
			recordEditorHistorySnapshot(stack, createSnapshot("applied"), {
				applyingHistory: true,
			}),
		).toBe("applied");

		expect(stack.current?.selectedZoomId).toBe("applied");
		expect(stack.past).toEqual([]);
	});

	it("caps the past stack at the configured history depth", () => {
		const stack = createEditorHistoryStack();

		recordEditorHistorySnapshot(stack, createSnapshot("0"));
		recordEditorHistorySnapshot(stack, createSnapshot("1"), { maxEntries: 2 });
		recordEditorHistorySnapshot(stack, createSnapshot("2"), { maxEntries: 2 });
		recordEditorHistorySnapshot(stack, createSnapshot("3"), { maxEntries: 2 });

		expect(stack.past.map((snapshot) => snapshot.selectedZoomId)).toEqual(["1", "2"]);
	});

	it("resets all history stacks", () => {
		const stack = createEditorHistoryStack();

		recordEditorHistorySnapshot(stack, createSnapshot("first"));
		recordEditorHistorySnapshot(stack, createSnapshot("second"));
		undoEditorHistoryStack(stack, createSnapshot("second"));
		resetEditorHistoryStack(stack);

		expect(stack).toEqual(createEditorHistoryStack());
	});

	it("clones snapshots before storing them", () => {
		const snapshot = createSnapshot("first");
		const cloned = cloneEditorHistorySnapshot(snapshot);

		cloned.selectedZoomId = "changed";

		expect(snapshot.selectedZoomId).toBe("first");
		expect(areEditorHistorySnapshotsEqual(snapshot, createSnapshot("first"))).toBe(true);
	});
});

describe("live caption history", () => {
	const captions = [{ id: "cue", text: "original", startMs: 0, endMs: 1000 }];
	const first = { ...createSnapshot("1"), autoCaptions: captions };
	const second = { ...createSnapshot("2"), autoCaptions: captions };
	function setup(latest = second) {
		const stack = createEditorHistoryStack();
		recordEditorHistorySnapshot(stack, first);
		recordEditorHistorySnapshot(stack, latest);
		return stack;
	}

	it("keeps the editor's immutable captions while cloning every other track", () => {
		const stack = setup();
		const restored = restoreLiveEditorHistory(stack, second, "undo")!;
		expect(restored.autoCaptions).toBe(captions);
		expect(restored.zoomRegions).not.toBe(first.zoomRegions);
		expect(restored.clipRegions).not.toBe(first.clipRegions);
		expect(recordEditorHistorySnapshot(stack, restored, { applyingHistory: true })).toBe(
			"applied",
		);
		expect(restoreLiveEditorHistory(stack, restored, "redo")?.autoCaptions).toBe(captions);
	});

	it("isolates caption changes, stale renders and detached callers", () => {
		const edited = { ...second, autoCaptions: [{ ...captions[0], text: "edited" }] };
		const stack = setup(edited);
		const undo = restoreLiveEditorHistory(stack, edited, "undo")!;
		expect(undo.autoCaptions).toEqual(captions);
		expect(undo.autoCaptions[0]).not.toBe(captions[0]);
		recordEditorHistorySnapshot(stack, undo, { applyingHistory: true });
		const redo = restoreLiveEditorHistory(stack, undo, "redo")!;
		expect(redo.autoCaptions).toEqual(edited.autoCaptions);
		expect(redo.autoCaptions[0]).not.toBe(edited.autoCaptions[0]);
		expect(restoreLiveEditorHistory(setup(edited), first, "undo")?.autoCaptions).not.toBe(
			captions,
		);
		expect(restoreLiveEditorHistory(setup(), edited, "undo")?.autoCaptions).not.toBe(captions);
		const detached = setup();
		const previous = undoEditorHistoryStack(detached, second)!;
		previous.autoCaptions[0].text = "external";
		expect(first.autoCaptions[0].text).toBe("original");
		expect(redoEditorHistoryStack(detached, first)?.autoCaptions[0]).not.toBe(captions[0]);
	});

	it("retains ten redo steps when non-caption edits share a large track", () => {
		const stack = createEditorHistoryStack();
		const shared = [{ ...captions[0], text: "x".repeat(4_000_000) }];
		let live: EditorHistorySnapshot = first;
		for (let i = 0; i <= 20; i++) {
			live = { ...createSnapshot(String(i)), autoCaptions: shared };
			recordEditorHistorySnapshot(stack, live);
		}
		for (const direction of ["undo", "redo"] as const) {
			for (let i = 1; i <= 10; i++) {
				live = restoreLiveEditorHistory(stack, live, direction)!;
				expect(live.selectedZoomId).toBe(String(direction === "undo" ? 20 - i : 10 + i));
				recordEditorHistorySnapshot(stack, live, { applyingHistory: true });
			}
		}
		expect(stack.past).toHaveLength(20);
		expect(stack.future).toHaveLength(0);
	});
});
