import { expect, it } from "vitest";
import { getPlayheadDisplayTime, snapRegionSpan } from "./clipPresentation";

it("matches linear snapping for shared cuts, gaps, overlaps, unsorted previews and equal distances", () => {
	const clips = [0, 1000, 2200, 3200].map((start) => ({
		span: { start, end: start + 1000 },
		displaySpan: { start: start + 12, end: start + 988 },
	}));
	const overlap = { span: { start: 950, end: 1500 }, displaySpan: { start: 980, end: 1480 } };
	const targets = [0, 5, 995, 1000, 1005, 1200, 2000, 2100, 2200, 3199, 3200, 4200, 5000];
	for (const preview of [
		clips,
		[...clips].reverse(),
		[clips[0], overlap, ...clips.slice(1)],
		[],
		[...clips, clips[0]],
	]) {
		for (const edge of [undefined, "start", "end"] as const) {
			for (const target of targets) {
				for (const offset of [-9, -4, 0, 4, 9]) {
					const span = { start: target + offset, end: target + offset + 1000 };
					let best = 8;
					let delta = 0;
					for (const side of edge ? [edge] : (["start", "end"] as const)) {
						const position = getPlayheadDisplayTime(span[side], preview, side);
						for (const point of targets) {
							const distance = Math.abs(
								position - getPlayheadDisplayTime(point, preview, side),
							);
							if (distance <= best) {
								best = distance;
								delta = point - span[side];
							}
						}
					}
					expect(snapRegionSpan(span, targets, preview, 1, edge)).toEqual({
						start: span.start + (edge === "end" ? 0 : delta),
						end: span.end + (edge === "start" ? 0 : delta),
					});
				}
			}
		}
	}
});
