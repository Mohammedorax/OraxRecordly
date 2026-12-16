import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerPreviewProxyHandlers } from "./previewProxy";

const state = vi.hoisted(() => ({
	root: "",
	handlers: new Map<
		string,
		(
			event: { sender: EventEmitter },
			source: string,
		) => Promise<{ success: boolean; path: string }>
	>(),
	build: vi.fn(),
	approved: vi.fn(),
}));
vi.mock("electron", () => ({
	app: { once: vi.fn() },
	ipcMain: { handle: state.handlers.set.bind(state.handlers) },
}));
vi.mock("../../appPaths", () => ({
	get USER_DATA_PATH() {
		return state.root;
	},
}));
vi.mock("../ffmpeg/binary", () => ({
	getFfmpegBinaryPath: () => "",
	getFfprobeBinaryPath: () => "",
}));
vi.mock("../project/manager", () => ({ resolveApprovedLocalMediaPath: state.approved }));
vi.mock("../utils", () => ({ normalizeVideoSourcePath: (file: string) => file }));
vi.mock("../ffmpeg/previewProxy", () => ({ preparePreviewProxy: state.build }));

describe("temporary preview ownership", () => {
	let input: string;
	let sender: EventEmitter;
	const run = (action: string, caller = sender, source = input, start = 0) => {
		const handler = state.handlers.get(`${action}-preview-proxy`);
		if (!handler) throw new Error("Missing handler");
		return handler({ sender: caller }, source, start);
	};

	beforeEach(async () => {
		state.root = await fs.mkdtemp(path.join(os.tmpdir(), "proxy-test-"));
		input = path.join(state.root, "original.mp4");
		await fs.writeFile(input, "original");
		sender = new EventEmitter();
		state.approved.mockReset().mockResolvedValue(input);
		state.build
			.mockReset()
			.mockImplementation(async (_, output) => fs.writeFile(output, "copy"));
		registerPreviewProxyHandlers();
	});
	afterEach(async () => {
		expect(await fs.readFile(input, "utf8")).toBe("original");
		await fs.rm(state.root, { recursive: true, force: true });
	});

	it("keeps one adjacent preview and ignores a stale release after a seek", async () => {
		const first = await run("create");
		const next = await run("create", sender, input, 30);
		expect(await fs.readFile(first.path, "utf8")).toBe("copy");
		const third = await run("create", sender, input, 60);
		await run("release");
		await expect(fs.stat(first.path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readFile(next.path, "utf8")).toBe("copy");
		expect(await fs.readFile(third.path, "utf8")).toBe("copy");
		await run("release", sender, input, 30);
		await run("release", sender, input, 60);
		expect(await fs.readdir(state.root)).toEqual(["original.mp4"]);
	});

	it("allows only the creating window and original source to release its preview", async () => {
		const result = await run("create");
		expect(result.success).toBe(true);
		await run("release", new EventEmitter());
		await run("release", sender, result.path);
		expect(await fs.readFile(result.path, "utf8")).toBe("copy");
		await run("release");
		expect(await fs.readdir(state.root)).toEqual(["original.mp4"]);
		expect(sender.listenerCount("destroyed")).toBe(0);
	});

	it("retries a busy preview after the decoder releases its file handle", async () => {
		const result = await run("create");
		expect(result.success).toBe(true);
		const remove = vi
			.spyOn(fs, "rm")
			.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
		try {
			await run("release");
			expect(remove).toHaveBeenCalledTimes(2);
			expect(await fs.readdir(state.root)).toEqual(["original.mp4"]);
		} finally {
			remove.mockRestore();
		}
	});

	it("rejects remote and unapproved files without starting a conversion", async () => {
		state.approved.mockResolvedValue(null);
		expect((await run("create", sender, "https://example.org/a.mp4")).success).toBe(false);
		expect((await run("create")).success).toBe(false);
		expect(state.build).not.toHaveBeenCalled();
	});

	it("discards partial output on transcoder failure", async () => {
		state.build.mockImplementation(async (_, file) => {
			await fs.writeFile(file, "partial");
			throw new Error("failed");
		});
		expect((await run("create")).success).toBe(false);
		expect(await fs.readdir(state.root)).toEqual(["original.mp4"]);
	});

	it("aborts on renderer loss and never returns the in-flight file", async () => {
		let aborted = false;
		state.build.mockImplementation(async (_, file, _tools, controller: AbortController) => {
			await fs.writeFile(file, "partial");
			sender.emit("render-process-gone");
			aborted = controller.signal.aborted;
		});
		expect((await run("create")).success).toBe(false);
		expect(aborted).toBe(true);
		await vi.waitFor(async () =>
			expect(await fs.readdir(state.root)).toEqual(["original.mp4"]),
		);
	});
});
