import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getFfprobeBinaryPath } from "./binary";

const app = vi.hoisted(() => ({ isPackaged: false, getAppPath: () => "/app" }));
vi.mock("electron", () => ({ app }));
vi.mock("node:fs", () => ({ existsSync: () => true }));

afterEach(() => vi.unstubAllGlobals());

it("selects native Apple Silicon FFprobe in development and in the app bundle", () => {
	vi.stubGlobal("process", {
		...process,
		platform: "darwin",
		arch: "arm64",
		resourcesPath: "/bundle/Resources",
	});
	expect(getFfprobeBinaryPath()).toBe(path.join("/app", ".tmp/mac-ffprobe/arm64/ffprobe"));
	app.isPackaged = true;
	expect(getFfprobeBinaryPath()).toBe(path.join("/bundle/Resources", "ffprobe/ffprobe"));
});
