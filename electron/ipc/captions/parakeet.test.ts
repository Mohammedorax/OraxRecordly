import { expect, it } from "vitest";
import { mergeParakeetWindows, parseParakeetWords } from "./parakeet";
import { assertParakeetModelDirectory } from "./parakeetModel";

it("keeps subwords and punctuation together at the window offset", () => {
	expect(
		parseParakeetWords(
			{
				text: "Testing!",
				tokens: ["▁Test", "ing", "▁!"],
				timestamps: [0, 0.2, 0.4],
				durations: [0.2, 0.2, 0.1],
			},
			30000,
		),
	).toEqual([{ text: "Testing!", startMs: 30000, endMs: 30500 }]);
});
it("rejects missing timings", () => {
	expect(() =>
		parseParakeetWords({ text: "test", tokens: ["test"], timestamps: [], durations: [] }),
	).toThrow(/timings/);
});
it("does not repeat a word crossing the seam", () => {
	const word = { text: "hello", startMs: 29800, endMs: 30200 };
	expect(mergeParakeetWindows([word], [word], 30000).map((w) => w.text)).toEqual(["hello"]);
});
it("rejects a missing model before native recognition", async () => {
	await expect(assertParakeetModelDirectory("missing-parakeet-fixture")).rejects.toThrow();
});
