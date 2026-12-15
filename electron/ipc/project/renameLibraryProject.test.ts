import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { renameLibraryProject } from "./renameLibraryProject";

it("leaves a replacement project intact when it appears during a rename", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-rename-race-"));
	const source = path.join(dir, "Original.recordly");
	const copy = fs.copyFile;
	try {
		await fs.writeFile(source, "first");
		await fs.writeFile(source + ".png", "preview");
		vi.spyOn(fs, "copyFile").mockImplementationOnce(async (from, to, mode) => {
			await copy(from, to, mode);
			await fs.unlink(source);
			await fs.writeFile(source, "replacement");
		});
		await expect(
			renameLibraryProject(source, "Renamed", [source], (file) => [file + ".png"]),
		).rejects.toThrow("changed");
		expect(await fs.readFile(source, "utf8")).toBe("replacement");
		expect(await fs.readdir(dir)).toEqual(["Original.recordly", "Original.recordly.png"]);
	} finally {
		vi.restoreAllMocks();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

it("renames a library project with its preview without overwriting another project", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-rename-"));
	const original = path.join(dir, "Original.recordly"),
		target = path.join(dir, "Renamed.recordly");
	const sidecars = (file: string) => [`${file}.png`];
	try {
		await fs.writeFile(original, "project");
		await fs.writeFile(`${original}.png`, "preview");
		await fs.writeFile(target, "keep");
		await expect(
			renameLibraryProject(original, "Renamed", [original], sidecars),
		).rejects.toThrow();
		expect(await fs.readFile(target, "utf8")).toBe("keep");
		await fs.rm(target);
		await fs.writeFile(`${target}.bak`, "only backup");
		await expect(
			renameLibraryProject(original, "Renamed", [original], sidecars),
		).rejects.toThrow(/backup/i);
		expect(await fs.readFile(`${target}.bak`, "utf8")).toBe("only backup");
		expect(await fs.readFile(original, "utf8")).toBe("project");
		await fs.rm(`${target}.bak`);
		await expect(
			renameLibraryProject(original, "../escape", [original], sidecars),
		).rejects.toThrow();
		await expect(renameLibraryProject(original, "Renamed", [], sidecars)).rejects.toThrow();
		expect(await renameLibraryProject(original, "Renamed", [original], sidecars)).toBe(target);
		expect(await fs.readFile(target, "utf8")).toBe("project");
		expect(await fs.readFile(`${target}.png`, "utf8")).toBe("preview");
		await expect(fs.access(original)).rejects.toThrow();
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
