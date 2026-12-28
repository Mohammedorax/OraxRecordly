import { expect, it } from "vitest";
import { DEFAULT_SHORTCUTS, findConflict, isExportShortcut, OPEN_EXPORT } from "./shortcuts";

const key = (edit: Partial<KeyboardEvent> = {}) =>
	({
		key: "e",
		code: "KeyE",
		ctrlKey: true,
		metaKey: false,
		shiftKey: false,
		altKey: false,
		...edit,
	}) as KeyboardEvent;
it("supports Ctrl+E on Arabic and English keyboards and Cmd+E on Mac", () => {
	expect(isExportShortcut(key(), false, DEFAULT_SHORTCUTS)).toBe(true);
	expect(isExportShortcut(key({ key: "ث" }), false, DEFAULT_SHORTCUTS)).toBe(true);
	expect(isExportShortcut(key({ ctrlKey: false, metaKey: true }), true, DEFAULT_SHORTCUTS)).toBe(
		true,
	);
	expect(isExportShortcut(key(), true, DEFAULT_SHORTCUTS)).toBe(false);
});
it("respects existing shortcuts, composition and modifiers", () => {
	for (const extra of [
		{ repeat: true },
		{ altKey: true },
		{ shiftKey: true },
		{ defaultPrevented: true },
		{ isComposing: true },
		{ metaKey: true },
	]) {
		expect(isExportShortcut(key(extra), false, DEFAULT_SHORTCUTS)).toBe(false);
	}
	expect(isExportShortcut(key(), false, { ...DEFAULT_SHORTCUTS, splitClip: OPEN_EXPORT })).toBe(
		false,
	);
	expect(findConflict(OPEN_EXPORT, "splitClip", DEFAULT_SHORTCUTS)?.type).toBe("fixed");
});
