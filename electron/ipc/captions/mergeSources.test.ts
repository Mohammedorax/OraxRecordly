import { expect, it } from "vitest";
import { mergeCaptionSources } from "./mergeSources";
import { parseWhisperJsonCues } from "./parser";

it("keeps system speech when the microphone has no speech", () => {
	const system = [{ id: "s", startMs: 0, endMs: 1000, text: "System speech" }];
	expect(mergeCaptionSources([], system)[0].text).toBe("System speech");
});
it("keeps both tracks, choosing mic only for overlapping words", () => {
	const mic = [{ id: "m", startMs: 1000, endMs: 2000, text: "Mic speech" }];
	const system = [
		{
			id: "s",
			startMs: 0,
			endMs: 3000,
			text: "Before conflict after",
			words: [
				{ text: "Before", startMs: 0, endMs: 900 },
				{ text: "conflict", startMs: 1100, endMs: 1900, leadingSpace: true },
				{ text: "after", startMs: 2100, endMs: 3000, leadingSpace: true },
			],
		},
	];
	expect(mergeCaptionSources(mic, system).map((cue) => cue.text)).toEqual([
		"Before",
		"Mic speech",
		"after",
	]);
});
it("retains real Whisper word timing through control tokens and punctuation", () => {
	const cues = parseWhisperJsonCues(
		JSON.stringify({
			transcription: [
				{
					offsets: { from: 0, to: 1000 },
					text: "Hello.",
					tokens: [
						{ text: "[_BEG_]", offsets: { from: 0, to: 0 } },
						{ text: " Hello", offsets: { from: 0, to: 900 } },
						{ text: ".", offsets: { from: 900, to: 900 } },
						{ text: "[_TT_50]", offsets: { from: 1000, to: 1000 } },
					],
				},
			],
		}),
	);
	expect(cues[0].words).toEqual([{ text: "Hello.", startMs: 0, endMs: 900 }]);
});

it("does not let mic sound labels replace system speech", () => {
	expect(
		mergeCaptionSources(
			[{ id: "m", startMs: 0, endMs: 2000, text: "[Coughing]" }],
			[{ id: "s", startMs: 0, endMs: 2000, text: "The spoken paragraph." }],
		).map((c) => c.text),
	).toEqual(["The spoken paragraph."]);
});

it("preserves untimed speech next to timed words", async () => {
	const { segmentCuesIntoPhrases } = await import("./segment");
	const result = segmentCuesIntoPhrases(
		[
			{
				id: "a",
				startMs: 0,
				endMs: 1000,
				text: "First.",
				words: [{ text: "First.", startMs: 0, endMs: 1000 }],
			},
			{ id: "b", startMs: 1000, endMs: 3000, text: "There is a timeline editor." },
		],
		[],
	);
	expect(result.map((c) => c.text).join(" ")).toContain("There is a timeline editor.");
});

it("preserves system speech between timed microphone words", () => {
	const result = mergeCaptionSources(
		[
			{
				id: "mic",
				startMs: 0,
				endMs: 3000,
				text: "Hello again",
				words: [
					{ text: "Hello", startMs: 0, endMs: 600 },
					{ text: "again", startMs: 2400, endMs: 3000 },
				],
			},
		],
		[{ id: "system", startMs: 1000, endMs: 1800, text: "In the gap" }],
	);
	expect(result.map((cue) => cue.text)).toContain("In the gap");
});

it("retains the unopposed portions of an untimed system cue", () => {
	const result = mergeCaptionSources(
		[
			{
				id: "mic",
				startMs: 0,
				endMs: 3000,
				text: "Mic",
				words: [{ text: "Mic", startMs: 1000, endMs: 2000 }],
			},
		],
		[{ id: "system", startMs: 0, endMs: 3000, text: "System paragraph" }],
	);
	expect(
		result
			.filter((cue) => cue.text === "System paragraph")
			.map(({ startMs, endMs }) => [startMs, endMs]),
	).toEqual([
		[0, 1000],
		[2000, 3000],
	]);
});

it("splits a long system paragraph around disjoint mic speech without clipping touching edges", () => {
	const mic = [
		[0, 10],
		[20, 30],
		[30, 40],
		[50, 60],
		[70, 80],
	].map(([startMs, endMs], i) => ({ id: String(i), startMs, endMs, text: "Mic" }));
	const system = [{ id: "s", startMs: 10, endMs: 70, text: "System" }];
	const gaps = (track: typeof mic) =>
		mergeCaptionSources(track, system)
			.filter((c) => c.text === "System")
			.map((c) => [c.startMs, c.endMs]);
	const expected = [
		[10, 20],
		[40, 50],
		[60, 70],
	];
	expect(gaps(mic)).toEqual(expected);
	expect(gaps([...mic].reverse())).toEqual(expected);
	expect(
		gaps([
			...mic.slice(0, 2),
			{ id: "nested", startMs: 21, endMs: 27, text: "Mic" },
			...mic.slice(2),
		]),
	).toEqual(expected);
});

it("retains original comparisons for zero-length, inverted and nonfinite word queries", () => {
	const result = mergeCaptionSources(
		[{ id: "m", text: "Mic", startMs: 10, endMs: 30 }],
		[
			{
				id: "s",
				text: "System",
				startMs: 0,
				endMs: 50,
				words: [
					{ text: "edge", startMs: 10, endMs: 10 },
					{ text: "inside", startMs: 20, endMs: 20 },
					{ text: "inverted", startMs: 23, endMs: 17 },
					{ text: "unknown", startMs: NaN, endMs: 50 },
				],
			},
		],
	);
	expect(result.flatMap((c) => c.words ?? []).map((w) => w.text)).toEqual(["edge", "unknown"]);
});

it("checks sound events against the original system track, including overlap and touching boundaries", () => {
	const events = [0, 10, 20].map((startMs) => ({
		id: String(startMs),
		startMs,
		endMs: startMs + 10,
		text: "[noise]",
	}));
	const system = [{ id: "s", startMs: 10, endMs: 20, text: "System" }];
	expect(mergeCaptionSources(events, system).map((c) => c.text)).toEqual([
		"[noise]",
		"System",
		"[noise]",
	]);
});
