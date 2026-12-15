import { describe, expect, it, vi } from "vitest";
import type { ExportSettings } from "@/lib/exporter/types";
import {
	addExportVariant,
	MAX_EXPORT_VARIANTS,
	runExportVariants,
	updateProjectQueue,
} from "./exportQueue";

const jobs: ExportSettings[] = [{ format: "mp4" }, { format: "gif" }];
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
