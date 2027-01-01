import { once } from "node:events";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createServer, get, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { approvedLocalReadPaths } from "./ipc/state";
import { buildMediaUrl, ensureMediaServer } from "./mediaServer";

vi.mock("node:http", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:http")>();
	return { ...original, createServer: vi.fn(original.createServer) };
});
vi.mock("node:fs", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs")>();
	return { ...original, createReadStream: vi.fn(original.createReadStream) };
});

let server: Server;
let url: string;
let root: string;
let file: string;
const data = Buffer.alloc(8 * 1024 * 1024, 42);
data[1] = 77;
beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "media-stream-"));
	file = path.join(root, "synthetic.mp4");
	await fs.writeFile(file, data);
	file = await fs.realpath(file);
	approvedLocalReadPaths.add(file);
	url = buildMediaUrl(await ensureMediaServer(), file);
	server = vi.mocked(createServer).mock.results[0].value;
});
afterAll(async () => {
	server.close();
	server.closeAllConnections();
	approvedLocalReadPaths.delete(file);
	await fs.rm(root, { recursive: true, force: true });
});

it("serves complete and ranged data and avoids opening a file for HEAD", async () => {
	const full = await fetch(url);
	expect(full.status).toBe(200);
	expect(Buffer.from(await full.arrayBuffer()).equals(data)).toBe(true);
	const partial = await fetch(url, { headers: { Range: "bytes=1-7" } });
	expect(partial.status).toBe(206);
	expect(partial.headers.get("content-range")).toBe(`bytes 1-7/${data.length}`);
	expect(Buffer.from(await partial.arrayBuffer())).toEqual(data.subarray(1, 8));
	vi.mocked(createReadStream).mockClear();
	for (const headers of [undefined, { Range: "bytes=1-7" }]) {
		const head = await fetch(url, { method: "HEAD", headers });
		expect(head.status).toBe(headers ? 206 : 200);
	}
	expect(createReadStream).not.toHaveBeenCalled();
});

it.each([false, true])("closes the source after a dropped response (range=%s)", async (range) => {
	vi.mocked(createReadStream).mockClear();
	const request = get(url, { headers: range ? { Range: "bytes=1-" } : {} });
	const [response] = await once(request, "response");
	await once(response, "data");
	response.destroy();
	expect(createReadStream).toHaveBeenCalledOnce();
	const stream = vi.mocked(createReadStream).mock.results[0].value;
	await vi.waitFor(() => expect(stream.closed).toBe(true));
});

it("does not open a stream if the client disconnected during stat", async () => {
	vi.mocked(createReadStream).mockClear();
	let resume!: () => void;
	const gate = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const stats = await fs.stat(file);
	const stat = vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
		await gate;
		return stats;
	});
	try {
		const request = get(url);
		request.on("error", () => {});
		const [, response] = await once(server, "request");
		await vi.waitFor(() => expect(stat).toHaveBeenCalled());
		const closed = once(response, "close");
		request.destroy();
		await closed;
		resume();
		await new Promise((resolve) => setImmediate(resolve));
		expect(createReadStream).not.toHaveBeenCalled();
	} finally {
		resume();
		stat.mockRestore();
	}
});
