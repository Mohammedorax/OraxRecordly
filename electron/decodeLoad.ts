import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import type { App } from "electron";

// React before saturation. Keep the encoder from oscillating between
// priorities when the load hovers near the threshold.
export class DecodePressure {
	private busy = false;
	private cool = 0;

	sample(load: number) {
		if (!Number.isFinite(load) || load < 0 || load > 100) return this.busy;
		this.cool = load <= 50 ? this.cool + 1 : 0;
		if (load >= 65) this.busy = true;
		else if (this.cool >= 3) this.busy = false;
		return this.busy;
	}
}

// This is an optional, read-only signal. Never block media startup on PDH.
export function watchDecodePressure(
	app: App,
	update: (busy: boolean, load?: number) => void,
	startup = false,
) {
	const pid = app.getAppMetrics().find((entry) => entry.type === "GPU")?.pid;
	if (!pid) return;
	const base = app.getAppPath().replace(/app\.asar$/, "app.asar.unpacked");
	const binary = path.join(
		base,
		"electron",
		"native",
		"bin",
		`win32-${process.arch}`,
		"recordly-decode-load.exe",
	);
	const child = spawn(binary, startup ? [String(pid), "--startup"] : [String(pid)], {
		windowsHide: true,
		stdio: ["ignore", "pipe", "ignore"],
	});
	const signal = new DecodePressure();
	const lines = createInterface({ input: child.stdout });
	let stopped = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		clearTimeout(timeout);
		lines.close();
		if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
		update(false);
	};
	// Expire stale measurements even if a driver stops returning samples.
	const timeout = setTimeout(stop, 5000);
	lines.on("line", (line) => {
		if (stopped || !/^(?:100|\d{1,2})$/.test(line)) return;
		timeout.refresh();
		update(signal.sample(Number(line)), Number(line));
	});
	child.once("error", stop);
	child.once("close", stop);
	lines.once("error", stop);
	return stop;
}

// Bound startup even for drivers which expose counters but never return data.
export async function initialDecodeLoad(app: App): Promise<number | undefined> {
	let stop: (() => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await new Promise<number | undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), 1500);
			stop = watchDecodePressure(app, (_, load) => resolve(load), true);
			if (!stop) resolve(undefined);
		});
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		stop?.();
	}
}
