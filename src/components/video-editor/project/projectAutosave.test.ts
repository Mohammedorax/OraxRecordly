import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectAutosave } from "./projectAutosave";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

it("saves the latest snapshot after 750ms idle and does not duplicate at the deadline", () => {
	const autosave = new ProjectAutosave();
	const save = vi.fn();
	autosave.schedule(() => save(1));
	vi.advanceTimersByTime(700);
	autosave.schedule(() => save(2));
	vi.advanceTimersByTime(749);
	expect(save).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(save).toHaveBeenCalledWith(2);
	vi.advanceTimersByTime(15_000);
	expect(save).toHaveBeenCalledTimes(1);
});

it("flushes once per 15 seconds during continuous editing", () => {
	const autosave = new ProjectAutosave();
	const save = vi.fn();
	for (let i = 0; i < 60; i++) {
		autosave.schedule(() => save(i));
		vi.advanceTimersByTime(500);
	}
	expect(save.mock.calls).toEqual([[29], [59]]);
});

it("drops both deadlines when switching projects", () => {
	const autosave = new ProjectAutosave();
	const save = vi.fn();
	autosave.schedule(save);
	autosave.cancel();
	vi.advanceTimersByTime(16_000);
	expect(save).not.toHaveBeenCalled();
});
