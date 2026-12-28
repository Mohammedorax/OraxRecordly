import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { DecodePressure } from "./decodeLoad";
import {
	canPrepareAdaptivePreview,
	configureDecodeMonitor,
	followPreviewPriority,
	hasLargePreview,
	limitExportDecode,
	setLargePreview,
	watchAdaptiveConversion,
} from "./exportScheduling";
import {
	buildNativeScalePadStaticLayoutArgs,
	softwareExportThreads,
} from "./ipc/nativeVideoExport";

const first = Symbol();
const second = Symbol();
it("yields only in-flight automatic conversions to the CPU encoder", () => {
	const ready = new AbortController();
	const pending = new AbortController();
	watchAdaptiveConversion(ready)();
	const stop = watchAdaptiveConversion(pending);
	const child = Object.assign(new EventEmitter(), { pid: 42 }) as ChildProcess;
	followPreviewPriority(child);
	expect(pending.signal.aborted).toBe(true);
	expect(ready.signal.aborted).toBe(false);
	const racing = new AbortController();
	watchAdaptiveConversion(racing)();
	expect(racing.signal.aborted).toBe(true);
	stop();
	child.emit("exit");
	const next = new AbortController();
	watchAdaptiveConversion(next)();
	expect(next.signal.aborted).toBe(false);
});
afterEach(() => {
	configureDecodeMonitor(undefined);
	setLargePreview(first, false);
	setLargePreview(second, false);
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("requires three consecutive cool readings before restoring throughput", () => {
	const signal = new DecodePressure();
	expect([64, 65, 49, 49, 54, 0, 50, 50].map((n) => signal.sample(n))).toEqual([
		false,
		true,
		true,
		true,
		true,
		true,
		true,
		false,
	]);
	for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, 101]) {
		expect(signal.sample(invalid)).toBe(false);
	}
});

it("shares the sensor only during overlap and bounds 4K decoder backoff at chunk handoff", () => {
	vi.useFakeTimers();
	const stop = vi.fn();
	let report!: (busy: boolean) => void;
	const start = vi.fn((update: typeof report) => {
		report = update;
		return stop;
	});
	configureDecodeMonitor(start);
	const firstNotify = vi.fn();
	const secondNotify = vi.fn();
	setLargePreview(first, true, firstNotify);
	expect(start).not.toHaveBeenCalled();
	const spawnWorker = (pid: number) => {
		const child = Object.assign(new EventEmitter(), { pid }) as ChildProcess;
		followPreviewPriority(child);
		return child;
	};
	const { PRIORITY_NORMAL, PRIORITY_LOW, PRIORITY_BELOW_NORMAL } = os.constants.priority;
	const priorities = new Map<number, number>();
	vi.spyOn(os, "getPriority").mockImplementation(
		(pid = 0) => priorities.get(pid) ?? PRIORITY_NORMAL,
	);
	vi.spyOn(os, "setPriority").mockImplementation((pid, value) => {
		priorities.set(pid, value);
	});
	const one = spawnWorker(42);
	const two = spawnWorker(43);
	expect(start).toHaveBeenCalledTimes(1);
	report(true);
	report(true);
	expect(firstNotify).toHaveBeenCalledExactlyOnceWith(true);
	if (process.platform === "win32") {
		expect(priorities.get(42)).toBe(PRIORITY_LOW);
		expect(priorities.get(43)).toBe(PRIORITY_LOW);
	}
	setLargePreview(second, true, secondNotify);
	expect(secondNotify).toHaveBeenCalledWith(true);
	setLargePreview(first, false);
	expect(firstNotify).toHaveBeenLastCalledWith(false);
	one.emit("exit");
	one.emit("close");
	expect(stop).not.toHaveBeenCalled();
	report(false);
	if (process.platform === "win32") expect(priorities.get(43)).toBe(PRIORITY_BELOW_NORMAL);
	report(true);
	two.emit("close");
	expect(stop).toHaveBeenCalledTimes(1);
	expect(secondNotify).toHaveBeenLastCalledWith(false);
	expect(limitExportDecode()).toBe(true);
	const args = buildNativeScalePadStaticLayoutArgs(
		{
			inputPath: "in.mp4",
			outputPath: "out.mp4",
			width: 3840,
			height: 2160,
			contentWidth: 3840,
			contentHeight: 2160,
			offsetX: 0,
			offsetY: 0,
			backgroundColor: "#000000",
			frameRate: 60,
			bitrate: 60000000,
			encodingMode: "balanced",
		},
		"cpu",
	);
	expect(args[args.indexOf("-threads:v") + 1]).toBe("1");
	expect(args[args.lastIndexOf("-threads:v") + 1]).toBe(String(softwareExportThreads().encode));
	vi.advanceTimersByTime(3001);
	expect(limitExportDecode()).toBe(false);
});

it("shares a headroom sample and rechecks worker ownership before admitting a proxy", async () => {
	vi.useFakeTimers();
	let total = 0;
	let idle = 0;
	const cpus = vi.spyOn(os, "cpus").mockImplementation(() => [
		{
			model: "test",
			speed: 1000,
			times: { user: total - idle, sys: 0, irq: 0, nice: 0, idle },
		},
	]);
	const memory = vi.spyOn(os, "freemem").mockReturnValue(1024 ** 3);
	const sample = async (available: number) => {
		total += 100;
		idle += available;
		await vi.advanceTimersByTimeAsync(300);
	};
	expect(await canPrepareAdaptivePreview()).toBe(false);
	setLargePreview(first, true);
	const requests = [canPrepareAdaptivePreview(), canPrepareAdaptivePreview()];
	await sample(19);
	expect(await Promise.all(requests)).toEqual([false, false]);
	expect(cpus).toHaveBeenCalledTimes(2);
	const healthy = canPrepareAdaptivePreview();
	await sample(20);
	expect(await healthy).toBe(true);
	const busy = canPrepareAdaptivePreview();
	const child = Object.assign(new EventEmitter(), { pid: 42 }) as ChildProcess;
	vi.spyOn(os, "getPriority").mockReturnValue(os.constants.priority.PRIORITY_LOW);
	followPreviewPriority(child);
	await sample(70);
	expect(await busy).toBe(false);
	expect(await canPrepareAdaptivePreview()).toBe(false);
	child.emit("exit");
	memory.mockReturnValue(512 * 1024 ** 2);
	const lowMemory = canPrepareAdaptivePreview();
	await sample(90);
	expect(await lowMemory).toBe(false);
});

it("retains the shared budget until the last visible editor stops", () => {
	expect(softwareExportThreads(8).encode).toBe(8);
	setLargePreview(first, true);
	setLargePreview(first, true);
	setLargePreview(second, true);
	setLargePreview(first, false);
	expect(softwareExportThreads(8).encode).toBe(4);
	setLargePreview(second, false);
	expect(hasLargePreview()).toBe(false);
	expect(softwareExportThreads(8).encode).toBe(8);
});

it.runIf(process.platform === "win32")("yields and restores only a live owned worker", () => {
	const child = Object.assign(new EventEmitter(), { pid: 42 }) as ChildProcess;
	const { PRIORITY_BELOW_NORMAL, PRIORITY_NORMAL } = os.constants.priority;
	let priority: number = PRIORITY_NORMAL;
	vi.spyOn(os, "getPriority").mockImplementation(() => priority);
	const apply = vi.spyOn(os, "setPriority").mockImplementation((_pid, value) => {
		priority = value;
	});
	setLargePreview(first, true);
	followPreviewPriority(child);
	setLargePreview(second, true);
	setLargePreview(first, false);
	expect(apply).toHaveBeenCalledExactlyOnceWith(42, PRIORITY_BELOW_NORMAL);
	setLargePreview(second, false);
	expect(apply).toHaveBeenLastCalledWith(42, PRIORITY_NORMAL);
	priority = os.constants.priority.PRIORITY_LOW;
	setLargePreview(first, true);
	setLargePreview(first, false);
	priority = PRIORITY_NORMAL;
	child.emit("exit");
	setLargePreview(first, true);
	expect(apply).toHaveBeenCalledTimes(2);
});

it("ignores failed spawns without targeting the editor process", () => {
	const apply = vi.spyOn(os, "setPriority").mockImplementation(() => {});
	setLargePreview(first, true);
	followPreviewPriority({ pid: 0 } as ChildProcess);
	followPreviewPriority({} as ChildProcess);
	expect(apply).not.toHaveBeenCalled();
});
