import { afterEach, expect, it, vi } from "vitest";
import { GifFrameQueue } from "./gifFrameQueue";

afterEach(() => vi.unstubAllGlobals());
function setup() {
	const workers: MockWorker[] = [];
	class MockWorker {
		terminate = vi.fn();
		postMessage = vi.fn();
		onmessage!: Worker["onmessage"];
		onerror!: Worker["onerror"];
		constructor() {
			workers.push(this);
		}
		send(index: number) {
			this.onmessage?.call(
				this as unknown as Worker,
				new MessageEvent("message", {
					data: { index, data: [new Uint8Array([index, 99])], cursor: 1, pageSize: 2 },
				}),
			);
		}
	}
	vi.stubGlobal("Worker", MockWorker);
	vi.stubGlobal("navigator", { hardwareConcurrency: 3 });
	const read = vi.fn(() => ({ data: new Uint8ClampedArray(4) }));
	const canvas = { getContext: () => ({ getImageData: read }) } as unknown as HTMLCanvasElement;
	return { workers, read, canvas, q: new GifFrameQueue("", 1, 1, -1, 30) };
}
it("bounds pixel reads, orders worker replies and writes a single trailer", async () => {
	const { workers, read, canvas, q } = setup();
	await q.add(canvas);
	await q.add(canvas);
	const third = q.add(canvas);
	expect(read).toHaveBeenCalledTimes(2);
	workers[1].send(1);
	await third;
	const result = q.finish(() => {});
	workers[1].send(2);
	workers[0].send(0);
	expect([...new Uint8Array(await (await result).arrayBuffer())]).toEqual([0, 1, 2, 59]);
	q.abort();
	for (const w of workers) expect(w.terminate).toHaveBeenCalledTimes(1);
});
it("unblocks a waiting producer when cancelled", async () => {
	const { canvas, q } = setup();
	await q.add(canvas);
	await q.add(canvas);
	const pending = q.add(canvas);
	q.abort();
	await expect(pending).rejects.toThrow("cancelled");
});
it("fails finalization when a worker fails", async () => {
	const { workers, canvas, q } = setup();
	await q.add(canvas);
	const result = q.finish(() => {});
	workers[0].onerror?.call(workers[0] as unknown as Worker, new Event("error") as ErrorEvent);
	await expect(result).rejects.toThrow("worker failed");
	expect(workers[0].terminate).toHaveBeenCalledTimes(1);
});
