import { expect, it } from "vitest";
import {
	clipTransitionBlackAlpha,
	findActiveTransitionWindow,
	prepareClipTransitionWindows,
	resolveClipTransitionWindows,
} from "./clipTransitions";

it.each([
	"fade",
	"crossfade",
] as const)("matches a linear scan at touching cuts, gaps and arbitrary seeks for %s", (kind) => {
	const clips = Array.from({ length: 90 }, (_, i) => ({
		startMs: i * 500,
		endMs: i * 500 + (i % 9 === 3 ? 380 : 500),
	})).reverse();
	const settings = { kind, durationMs: 650 };
	const windows = prepareClipTransitionWindows(clips, settings);
	const reference = resolveClipTransitionWindows(clips, settings);
	expect(Object.isFrozen(windows)).toBe(true);
	expect(Object.isFrozen(windows[0])).toBe(true);
	expect(windows).toEqual(reference);
	for (const t of [
		NaN,
		Infinity,
		-Infinity,
		-5,
		0,
		...reference
			.flatMap((w) => [
				w.endMs,
				w.endMs + 0.01,
				w.startMs,
				w.startMs - 0.01,
				w.boundaryMs,
				w.boundaryMs + 2,
			])
			.reverse(),
	]) {
		expect(clipTransitionBlackAlpha(t, windows)).toBe(clipTransitionBlackAlpha(t, reference));
		expect(findActiveTransitionWindow(t, windows)).toEqual(
			findActiveTransitionWindow(t, reference),
		);
	}
});
it("keeps first-match behavior when clips overlap and caller arrays change", () => {
	const windows = prepareClipTransitionWindows(
		[
			{ startMs: 0, endMs: 100 },
			{ startMs: 100, endMs: 200 },
			{ startMs: 170, endMs: 270 },
		],
		{ kind: "fade", durationMs: 500 },
	);
	expect(findActiveTransitionWindow(133, windows)).toBe(windows[0]);
	const mutable = windows.map((w) => ({ ...w })).reverse();
	expect(findActiveTransitionWindow(133, mutable)).toBe(mutable[0]);
	mutable[0].startMs = 140;
	expect(findActiveTransitionWindow(133, mutable)).toBe(mutable[1]);
});
