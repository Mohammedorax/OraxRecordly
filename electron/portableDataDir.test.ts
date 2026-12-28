import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PORTABLE_MARKER_NAME, resolvePortableDataDir } from "./portableDataDir";

describe("Windows ZIP profile", () => {
	it("keeps installed, dev and Store editions on their current profile", () => {
		const options = {
			platform: "win32" as const,
			packaged: true,
			executablePath: path.resolve("OraxRecordly.exe"),
			canWrite: () => true,
			markerExists: () => false,
		};
		expect(resolvePortableDataDir(options)).toBeNull();
		const zip = { ...options, markerExists: () => true };
		for (const change of [
			{ devServer: true },
			{ windowsStore: true },
			{ packaged: false },
			{ platform: "linux" as const },
			{ canWrite: () => false },
			{ executablePath: path.resolve("other.exe") },
		]) {
			expect(resolvePortableDataDir({ ...zip, ...change })).toBeNull();
		}
		expect(resolvePortableDataDir(zip)).toBe(path.resolve("data"));
	});
	it("preserves an existing profile and falls back if session storage is not a directory", () => {
		const tmp = mkdtempSync(path.join(tmpdir(), "orax-zip-"));
		try {
			const input = {
				platform: "win32" as const,
				executablePath: path.join(tmp, "OraxRecordly.exe"),
				packaged: true,
			};
			writeFileSync(path.join(tmp, PORTABLE_MARKER_NAME), "portable");
			const dir = path.join(tmp, "data");
			mkdirSync(dir);
			writeFileSync(path.join(dir, "settings.json"), "{}");
			expect(resolvePortableDataDir(input)).toBe(dir);
			expect(readdirSync(dir)).toEqual(["session", "settings.json"]);
			const blocked = path.join(tmp, "blocked");
			mkdirSync(blocked);
			mkdirSync(path.join(blocked, "data"));
			writeFileSync(path.join(blocked, "data", "session"), "preserve");
			expect(resolvePortableDataDir({ ...input, portableExecutableDir: blocked })).toBeNull();
			expect(readdirSync(path.join(blocked, "data"))).toEqual(["session"]);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
