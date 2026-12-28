import { afterEach, expect, it, vi } from "vitest";
import { closeSmokeWindow, registerSmokeRoot } from "./smokeExportShutdown";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it.each([
	true,
	false,
])("unmounts before closing even when compositor frames stop (%s)", async (visible) => {
	vi.useFakeTimers();
	const actions: string[] = [];
	vi.stubGlobal("window", { close: () => actions.push("close") });
	vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
		visible ? setTimeout(callback, 16) : 42,
	);
	vi.stubGlobal("cancelAnimationFrame", vi.fn());
	registerSmokeRoot(() => actions.push("unmount"));
	const done = closeSmokeWindow();
	expect(actions).toEqual(["unmount"]);
	await vi.advanceTimersByTimeAsync(visible ? 32 : 250);
	await done;
	expect(actions).toEqual(["unmount", "close"]);
	expect(vi.getTimerCount()).toBe(0);
});
