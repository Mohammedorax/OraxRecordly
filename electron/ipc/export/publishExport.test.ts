import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moveExportedTempFile, saveExportBuffer } from "./publishExport";
import { validateExport } from "./validateExport";

vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));
let root: string;
let source: string;
let target: string;
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-publish-"));
	source = path.join(root, "pending.mp4");
	target = path.join(root, "final.mp4");
	await fs.writeFile(source, "new");
});
afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(root, { recursive: true, force: true });
});
describe("durable export publication", () => {
	it("does not overwrite a simultaneous export", async () => {
		const other = path.join(root, "other.mp4");
		await fs.writeFile(other, "other");
		const results = await Promise.allSettled(
			[source, other].map((file) => moveExportedTempFile(file, target, { exclusive: true })),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(await fs.readdir(root)).toHaveLength(2);
	});
	it("keeps the old destination on a cross-device failure", async () => {
		await fs.writeFile(target, "old");
		vi.spyOn(fs, "rename")
			.mockRejectedValueOnce(Object.assign(new Error("cross device"), { code: "EXDEV" }))
			.mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EPERM" }));
		await expect(moveExportedTempFile(source, target)).rejects.toThrow("locked");
		expect(await fs.readFile(source, "utf8")).toBe("new");
		expect(await fs.readFile(target, "utf8")).toBe("old");
		expect(await fs.readdir(root)).toHaveLength(2);
	});
	it("preserves the previous file when an in-memory export fails validation", async () => {
		await fs.writeFile(target, "old");
		await expect(
			saveExportBuffer(new TextEncoder().encode("new").buffer, target, {
				validate: async () => {
					throw new Error("Bad export");
				},
			}),
		).rejects.toThrow("Bad export");
		expect(await fs.readFile(target, "utf8")).toBe("old");
		expect(await fs.readdir(root)).toHaveLength(2);
	});
	it("does not replace a file that changed during validation", async () => {
		await fs.writeFile(target, "old");
		await expect(
			moveExportedTempFile(source, target, {
				validate: () => fs.writeFile(target, "external"),
			}),
		).rejects.toThrow("changed");
		expect(await fs.readFile(target, "utf8")).toBe("external");
	});
	it("cancels before publication when a renderer exits during validation", async () => {
		let active = true;
		await expect(
			moveExportedTempFile(source, target, {
				validate: async () => {
					active = false;
				},
				checkActive: () => {
					if (!active) throw new Error("cancelled");
				},
			}),
		).rejects.toThrow("cancelled");
		expect(await fs.readFile(source, "utf8")).toBe("new");
		await expect(fs.access(target)).rejects.toThrow();
	});
	it("rejects a full disk before staging a buffer", async () => {
		vi.spyOn(fs, "statfs").mockResolvedValueOnce({ bavail: 0, bsize: 4096 } as Awaited<
			ReturnType<typeof fs.statfs>
		>);
		await expect(saveExportBuffer(new ArrayBuffer(100), target)).rejects.toMatchObject({
			code: "ENOSPC",
		});
		expect(await fs.readdir(root)).toEqual(["pending.mp4"]);
	});
	it("decodes a real MP4 and rejects corrupted media", async () => {
		const file = path.resolve("tests/ui/fixtures/filmstrip.mp4");
		const expected = { width: 320, height: 180, durationSec: 6 };
		await validateExport(file, () => undefined, expected);
		await expect(
			validateExport(file, () => undefined, { ...expected, width: 640 }),
		).rejects.toThrow("dimensions");
		await expect(
			validateExport(file, () => undefined, { ...expected, durationSec: 20 }),
		).rejects.toThrow("duration");
		await expect(validateExport(source, () => undefined)).rejects.toThrow();
	}, 30000);
});
