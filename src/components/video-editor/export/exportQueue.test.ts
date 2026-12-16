import { describe, expect, it, vi } from "vitest";
import type { ExportSettings } from "@/lib/exporter/types";
import {
	addExportVariant,
	MAX_EXPORT_VARIANTS,
	restoreProjectQueues,
	runExportVariants,
	savedQueueId,
	serializeProjectQueues,
	updateProjectQueue,
} from "./exportQueue";

const jobs: ExportSettings[] = [{ format: "mp4" }, { format: "gif" }];
describe("durable export settings", () => {
	const id = "6d4cb693-2d15-4434-87ff-f3e892601a3f";
	const mp4 = {
		format: "mp4",
		quality: "good",
		encodingMode: "balanced",
		pipelineModel: "modern",
		backendPreference: "auto",
		mp4FrameRate: 30,
		alwaysAskExportLocation: false,
	} as const;
	const gif = {
		format: "gif",
		gifConfig: { loop: true, width: 640, height: 360, frameRate: 20, sizePreset: "medium" },
	} as const;
	it("restores settings only, always prompting for destination and excluding paths", () => {
		const input = {
			...mp4,
			tempFilePath: "D:/private.mp4",
			captionSidecar: { text: "secret" },
			arrayBuffer: [1, 2],
		};
		const raw = JSON.stringify(
			serializeProjectQueues(
				new Map([
					[id, [input, gif]],
					["C:/recording.mp4", [input]],
				]),
			),
		);
		expect(raw).not.toMatch(/private|secret|recording|arrayBuffer/);
		const restored = restoreProjectQueues(JSON.parse(raw));
		expect(restored.size).toBe(1);
		expect(restored.get(id)).toMatchObject([
			{ ...mp4, alwaysAskExportLocation: true },
			{ ...gif, alwaysAskExportLocation: true },
		]);
	});
	it("rejects corrupt settings, unsafe GIF dimensions and arbitrary project identifiers", () => {
		expect(savedQueueId("C:/private.mp4")).toBeNull();
		for (const data of [
			null,
			{},
			["bad"],
			[
				[
					id,
					[
						null,
						{},
						{ ...mp4, mp4FrameRate: 0 },
						{ ...gif, gifConfig: { ...gif.gifConfig, width: 50000 } },
						{ ...mp4, backendPreference: "D:/path" },
					],
				],
			],
		]) {
			expect(restoreProjectQueues(data).size).toBe(0);
		}
	});
	it("bounds project count, forgets removed queues and stores at most eight variants", () => {
		const queues = Array.from({ length: 30 }, (_, i) => [
			i.toString().padStart(8, "0") + id.slice(8),
			Array(30).fill(mp4),
		]);
		const result = restoreProjectQueues(queues);
		expect(result.size).toBe(24);
		expect(result.get("00000029" + id.slice(8))).toHaveLength(8);
		const removed = updateProjectQueue(result, "00000029" + id.slice(8), []);
		expect(restoreProjectQueues(serializeProjectQueues(removed)).size).toBe(23);
	});
});
describe("sequential exports", () => {
	it("keeps independent queues when an earlier project finishes after a switch", () => {
		const first = updateProjectQueue(new Map(), "first", jobs);
		const both = updateProjectQueue(first, "second", [jobs[0]]);
		const finished = updateProjectQueue(both, "first", (current) => current.slice(1));
		expect(finished.get("first")).toEqual([jobs[1]]);
		expect(finished.get("second")).toEqual([jobs[0]]);
		expect(updateProjectQueue(finished, "first", []).has("first")).toBe(false);
		expect(first.get("first")).toBe(jobs);
	});
	it("bounds the queue and copies options without holding the live state", () => {
		const input: ExportSettings = { format: "mp4", quality: "high" };
		const queue = addExportVariant([], input);
		expect(addExportVariant(queue, input)).toBe(queue);
		input.quality = "source";
		expect(queue[0].quality).toBe("high");
		const full = Array(MAX_EXPORT_VARIANTS).fill(input);
		expect(addExportVariant(full, jobs[1])).toBe(full);
	});
	it("never begins two renders at once and releases only completed jobs", async () => {
		const order: string[] = [];
		await expect(
			runExportVariants(
				jobs,
				async (job) => {
					order.push(job.format);
					await Promise.resolve();
					return "saved";
				},
				() => true,
				(job) => order.push("saved " + job.format),
			),
		).resolves.toBe("complete");
		expect(order).toEqual(["mp4", "saved mp4", "gif", "saved gif"]);
	});
	it("pauses after an edit even when the project path is unchanged", async () => {
		let changed = false;
		const done = vi.fn();
		await expect(
			runExportVariants(
				jobs,
				async () => {
					changed = true;
					return "saved";
				},
				() => !changed,
				done,
			),
		).resolves.toBe("changed");
		expect(done).toHaveBeenCalledExactlyOnceWith(jobs[0]);
	});
	it.each([
		"pending",
		"stopped",
	] as const)("stops at %s and keeps later variants", async (outcome) => {
		const run = vi.fn(async () => outcome),
			done = vi.fn();
		await expect(runExportVariants(jobs, run, () => true, done)).resolves.toBe(outcome);
		expect(run).toHaveBeenCalledOnce();
		expect(done).toHaveBeenCalledTimes(outcome === "pending" ? 1 : 0);
	});
});
