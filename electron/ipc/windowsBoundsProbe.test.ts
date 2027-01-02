import { startWindowBoundsCapture, stopWindowBoundsCapture } from "./cursor/bounds";
import { selectedWindowBounds, setSelectedSource } from "./state";

vi.mock("./paths/binaries", () => ({}));

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { HIDDEN_WINDOW_OPTIONS } from "../childProcess";
import { createWindowsBoundsProbe, resolveWindowsWindowBounds } from "./windowsWindowControl";

vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:child_process")>();
	return { ...original, spawn: vi.fn(original.spawn) };
});

vi.mock("./utils", () => ({
	parseWindowId: (id: string) => Number(id.split(":")[1]),
	getScreen: () => ({
		screenToDipPoint: ({ x, y }: { x: number; y: number }) => ({ x: x / 2, y: y / 2 }),
	}),
}));

const source = { id: "window:123:0", name: "Test" };
function mockWorker() {
	const child = Object.assign(new EventEmitter(), {
		kill: vi.fn(),
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		signalCode: null,
		exitCode: null,
	});
	vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcessWithoutNullStreams);
	return child;
}

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});

it("reads fresh DIP bounds, replaces a changed source and cancels on stop", async () => {
	const probe = createWindowsBoundsProbe();
	const child = mockWorker();
	const result = probe.read(source);
	expect(child.stdin.read().toString()).toBe("probe\n");
	child.stdout.write('{"x":-120,"y":40,');
	child.stdout.write('"width":800,"height":600}\r\n');
	expect(await result).toEqual({ x: -60, y: 20, width: 400, height: 300 });
	const second = probe.read(source);
	child.stdout.write('{"x":-20,"y":40,"width":800,"height":600}\n');
	expect((await second)?.x).toBe(-10);
	expect(spawn).toHaveBeenCalledTimes(1);
	const next = mockWorker();
	const pending = probe.read({ ...source, id: "window:456:0" });
	expect(child.kill).toHaveBeenCalledOnce();
	probe.stop();
	expect(await pending).toBeNull();
	expect(next.kill).toHaveBeenCalledOnce();
});

it("recovers after a timeout or broken pipe without accepting stale output", async () => {
	vi.useFakeTimers();
	const probe = createWindowsBoundsProbe();
	const hung = mockWorker();
	const pending = probe.read(source);
	await vi.advanceTimersByTimeAsync(5000);
	expect(await pending).toBeNull();
	expect(hung.kill).toHaveBeenCalledOnce();
	const broken = mockWorker();
	const retry = probe.read(source);
	hung.stdout.write('{"x":10,"y":40,"width":800,"height":600}\n');
	broken.stdin.emit("error", new Error("broken pipe"));
	expect(await retry).toBeNull();
	const recovered = mockWorker();
	const result = probe.read(source);
	recovered.stdout.write('{"x":10,"y":40,"width":800,"height":600}\n');
	expect((await result)?.x).toBe(5);
	probe.stop();
	expect(vi.getTimerCount()).toBe(0);
});

// PowerShell: $env:BENCH_WINDOW_BOUNDS=1; npx vitest run electron/ipc/windowsBoundsProbe.test.ts
it.runIf(process.platform === "win32" && process.env.BENCH_WINDOW_BOUNDS === "1")(
	"tracks a moving hidden form and restarts a terminated helper",
	async () => {
		const form = spawn(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`
		Add-Type -AssemblyName System.Windows.Forms
		$f = New-Object System.Windows.Forms.Form
		$f.StartPosition = "Manual"
		$f.SetBounds(80,90,640,480)
		try {
			[Console]::WriteLine($f.Handle.ToInt64())
			while ([Console]::ReadLine() -eq "move") {
				$f.Left += 10
				[Console]::WriteLine("moved")
			}
		} finally { $f.Dispose() }
	`,
			],
			HIDDEN_WINDOW_OPTIONS,
		);
		const lines = createInterface({ input: form.stdout });
		const probe = createWindowsBoundsProbe();
		try {
			const [handle] = await once(lines, "line");
			const target = { id: `window:${handle}:0`, name: "" };
			const samples = [];
			let x: number | undefined;
			for (let i = 0; i < 8; i++) {
				const start = performance.now();
				const expected = await resolveWindowsWindowBounds(target);
				const mid = performance.now();
				const actual = await probe.read(target);
				samples.push({
					oneShot: mid - start,
					session: performance.now() - mid,
					x: actual?.x,
				});
				expect(expected).not.toBeNull();
				expect(actual).toEqual(expected);
				expect(actual?.x).not.toBe(x);
				x = actual?.x;
				form.stdin.write("move\n");
				await once(lines, "line");
			}
			console.log(JSON.stringify(samples));
			const worker = vi.mocked(spawn).mock.results[1].value;
			const exited = once(worker, "exit");
			worker.kill();
			await exited;
			expect(await probe.read(target)).not.toBeNull();
			expect(spawn).toHaveBeenCalledTimes(3);
			const stopped = once(vi.mocked(spawn).mock.results[2].value, "exit");
			probe.stop();
			await stopped;
		} finally {
			probe.stop();
			form.kill();
		}
	},
	90000,
);

it("tracks the selected HWND across metadata changes, source switches and rapid restarts", async () => {
	const platform = process.platform;
	Object.defineProperty(process, "platform", { value: "win32" });
	vi.useFakeTimers();
	try {
		const first = mockWorker();
		setSelectedSource(source);
		startWindowBoundsCapture();
		setSelectedSource({ ...source, name: "Updated" });
		const reply = '{"x":10,"y":40,"width":800,"height":600}\n';
		first.stdout.write(reply);
		await vi.advanceTimersByTimeAsync(40);
		expect(selectedWindowBounds?.x).toBe(5);
		expect(first.stdin.read().toString()).toBe("probe\nprobe\n");
		// Simulate a wall-clock jump without firing the pending timeout.
		vi.setSystemTime(Date.now() + 30 * 60 * 1000);
		await vi.advanceTimersByTimeAsync(40);
		expect(selectedWindowBounds).toBeNull();
		first.stdout.write(reply);
		await vi.advanceTimersByTimeAsync(1);
		expect(selectedWindowBounds).toBeNull();
		await vi.advanceTimersByTimeAsync(40);
		first.stdout.write(reply);
		await vi.advanceTimersByTimeAsync(1);
		expect(selectedWindowBounds?.x).toBe(5);
		const next = mockWorker();
		setSelectedSource({ ...source, id: "window:444:0" });
		await vi.advanceTimersByTimeAsync(40);
		expect(first.kill).toHaveBeenCalledOnce();
		first.stdout.write(reply);
		expect(selectedWindowBounds).toBeNull();
		next.emit("exit");
		await vi.advanceTimersByTimeAsync(950);
		expect(spawn).toHaveBeenCalledTimes(2);
		const retry = mockWorker();
		await vi.advanceTimersByTimeAsync(120);
		expect(spawn).toHaveBeenCalledTimes(3);
		stopWindowBoundsCapture();
		const resumed = mockWorker();
		startWindowBoundsCapture();
		retry.stdout.write(reply);
		await vi.advanceTimersByTimeAsync(40);
		expect(selectedWindowBounds).toBeNull();
		resumed.stdout.write(reply);
		await vi.advanceTimersByTimeAsync(5);
		expect(selectedWindowBounds?.x).toBe(5);
		stopWindowBoundsCapture();
		expect(resumed.kill).toHaveBeenCalledOnce();
		expect(selectedWindowBounds).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		stopWindowBoundsCapture();
		setSelectedSource(null);
		Object.defineProperty(process, "platform", { value: platform });
	}
});

it("allows cold startup but expires a frozen warm query within half a second", async () => {
	vi.useFakeTimers();
	const probe = createWindowsBoundsProbe();
	const child = mockWorker();
	const first = probe.read(source);
	await vi.advanceTimersByTimeAsync(1500);
	child.stdout.write('{"x":10,"y":40,"width":800,"height":600}\n');
	expect((await first)?.x).toBe(5);
	const pending = probe.read(source);
	await vi.advanceTimersByTimeAsync(500);
	expect(await pending).toBeNull();
	expect(child.kill).toHaveBeenCalledOnce();
	probe.stop();
});

it("replaces a frozen warm helper once, then backs off after cold failure or a closed window", async () => {
	const platform = process.platform;
	Object.defineProperty(process, "platform", { value: "win32" });
	vi.useFakeTimers();
	try {
		const first = mockWorker();
		setSelectedSource(source);
		startWindowBoundsCapture();
		first.stdout.write('{"x":10,"y":40,"width":800,"height":600}\n');
		const replacement = mockWorker();
		await vi.advanceTimersByTimeAsync(600);
		expect(first.kill).toHaveBeenCalledOnce();
		expect(spawn).toHaveBeenCalledTimes(2);
		expect(selectedWindowBounds).toBeNull();
		await vi.advanceTimersByTimeAsync(5800);
		expect(replacement.kill).toHaveBeenCalledOnce();
		expect(spawn).toHaveBeenCalledTimes(2);
		const closed = mockWorker();
		await vi.advanceTimersByTimeAsync(250);
		expect(spawn).toHaveBeenCalledTimes(3);
		closed.stdout.write('{"x":10,"y":40,"width":800,"height":600}\n');
		await vi.advanceTimersByTimeAsync(40);
		closed.emit("exit");
		await vi.advanceTimersByTimeAsync(950);
		expect(spawn).toHaveBeenCalledTimes(3);
	} finally {
		stopWindowBoundsCapture();
		setSelectedSource(null);
		Object.defineProperty(process, "platform", { value: platform });
	}
});
