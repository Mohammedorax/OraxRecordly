import { describe, expect, it } from "vitest";
import { getEmbeddedCaptionSpan, getRegionDisplaySpan } from "./clipPresentation";
import { createTimelineSpanLookup } from "./timelineSpanLookup";

function clip(start: number, end: number) {
	return { span: { start, end }, displaySpan: { start: start + 0.123, end: end - 0.456 } };
}

describe("timeline row projections", () => {
	const ordered = [clip(0, 2.125), clip(2.125, 5.4), clip(7, 10.2)];
	it.each([
		{ label: "ordered cuts and gaps", clips: ordered },
		{ label: "a reversed selection", clips: [...ordered].reverse() },
		{ label: "overlapping drag previews", clips: [clip(0, 4), clip(2, 10)] },
		{ label: "duplicate starts", clips: [clip(0, 3), clip(0, 2)] },
		{ label: "a zero-length item", clips: [clip(0, 0), clip(0, 2)] },
		{ label: "an empty track", clips: [] },
	])("matches original interpolation for $label", ({ clips }) => {
		const lookup = createTimelineSpanLookup(clips);
		clips.forEach(({ span }, index) => {
			expect(lookup.clipSpan(span, index)).toStrictEqual(getRegionDisplaySpan(span, clips));
		});
		for (const start of [-1, 0, 0.25, 2.125, 3.5, 5.4, 6.5, 7, 10.2, 11]) {
			for (const length of [0, 0.5, 4, 12]) {
				const span = { start, end: start + length };
				expect(lookup.captionSpan(span)).toStrictEqual(getEmbeddedCaptionSpan(span, clips));
				expect(lookup.clipSpan(span, 1)).toStrictEqual(getRegionDisplaySpan(span, clips));
			}
		}
	});
});
