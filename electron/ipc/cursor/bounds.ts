import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";
import { ensureNativeWindowListBinary } from "../paths/binaries";
import {
	cachedNativeMacWindowSources,
	cachedNativeMacWindowSourcesAtMs,
	interactionCaptureCleanup,
	selectedSource,
	setCachedNativeMacWindowSources,
	setCachedNativeMacWindowSourcesAtMs,
	setInteractionCaptureCleanup,
	setSelectedWindowBounds,
	setWindowBoundsCaptureInterval,
	windowBoundsCaptureInterval,
} from "../state";
import type { NativeMacWindowSource, SelectedSource, WindowBounds } from "../types";
import { parseWindowId } from "../utils";
import { createWindowsBoundsProbe } from "../windowsWindowControl";

const execFileAsync = promisify(execFile);

const WINDOW_BOUNDS_POLL_INTERVAL_MS = 1000;
const WINDOWS_TRACKING_INTERVAL_MS = 33;
let stopActiveProbe: (() => void) | undefined;

export async function getNativeMacWindowSources(options?: { maxAgeMs?: number }) {
	if (process.platform !== "darwin") {
		return [] as NativeMacWindowSource[];
	}

	const maxAgeMs = options?.maxAgeMs ?? 5000;
	const now = Date.now();
	if (cachedNativeMacWindowSources && now - cachedNativeMacWindowSourcesAtMs < maxAgeMs) {
		return cachedNativeMacWindowSources;
	}

	try {
		const binaryPath = await ensureNativeWindowListBinary();
		const { stdout } = await execFileAsync(binaryPath, [], {
			...HIDDEN_WINDOW_OPTIONS,
			timeout: 30000,
			maxBuffer: 10 * 1024 * 1024,
		});

		const parsed = JSON.parse(stdout);
		if (!Array.isArray(parsed)) {
			return [] as NativeMacWindowSource[];
		}

		const entries = parsed.filter((entry: unknown): entry is NativeMacWindowSource => {
			if (!entry || typeof entry !== "object") {
				return false;
			}

			const candidate = entry as Partial<NativeMacWindowSource>;
			return typeof candidate.id === "string" && typeof candidate.name === "string";
		});

		setCachedNativeMacWindowSources(entries);
		setCachedNativeMacWindowSourcesAtMs(now);
		return entries;
	} catch {
		return cachedNativeMacWindowSources ?? ([] as NativeMacWindowSource[]);
	}
}

export function getWindowBoundsFromNativeSource(
	source?: NativeMacWindowSource | null,
): WindowBounds | null {
	if (!source) {
		return null;
	}

	const { x, y, width, height } = source;
	if (
		typeof x !== "number" ||
		!Number.isFinite(x) ||
		typeof y !== "number" ||
		!Number.isFinite(y) ||
		typeof width !== "number" ||
		!Number.isFinite(width) ||
		typeof height !== "number" ||
		!Number.isFinite(height)
	) {
		return null;
	}

	if (width <= 0 || height <= 0) {
		return null;
	}

	return { x, y, width, height };
}

export async function resolveMacWindowBounds(source: SelectedSource): Promise<WindowBounds | null> {
	const windowId = parseWindowId(source.id);
	if (!windowId) {
		return null;
	}

	try {
		const nativeSources = await getNativeMacWindowSources({ maxAgeMs: 250 });
		const matchedSource = nativeSources.find((entry) => parseWindowId(entry.id) === windowId);
		return getWindowBoundsFromNativeSource(matchedSource);
	} catch {
		return null;
	}
}

export function parseXwininfoBounds(stdout: string): WindowBounds | null {
	const absX = stdout.match(/Absolute upper-left X:\s+(-?\d+)/);
	const absY = stdout.match(/Absolute upper-left Y:\s+(-?\d+)/);
	const width = stdout.match(/Width:\s+(\d+)/);
	const height = stdout.match(/Height:\s+(\d+)/);

	if (!absX || !absY || !width || !height) {
		return null;
	}

	return {
		x: Number.parseInt(absX[1], 10),
		y: Number.parseInt(absY[1], 10),
		width: Number.parseInt(width[1], 10),
		height: Number.parseInt(height[1], 10),
	};
}

export async function resolveLinuxWindowBounds(
	source: SelectedSource,
): Promise<WindowBounds | null> {
	const windowId = parseWindowId(source?.id);

	if (windowId) {
		try {
			const { stdout } = await execFileAsync("xwininfo", ["-id", String(windowId)], {
				...HIDDEN_WINDOW_OPTIONS,
				timeout: 1500,
			});
			const bounds = parseXwininfoBounds(stdout);
			if (bounds && bounds.width > 0 && bounds.height > 0) {
				return bounds;
			}
		} catch {
			// fall back to title lookup below
		}
	}

	const windowTitle =
		typeof source.windowTitle === "string" ? source.windowTitle.trim() : source.name.trim();
	if (!windowTitle) {
		return null;
	}

	try {
		const { stdout } = await execFileAsync("xwininfo", ["-name", windowTitle], {
			...HIDDEN_WINDOW_OPTIONS,
			timeout: 1500,
		});
		const bounds = parseXwininfoBounds(stdout);
		return bounds && bounds.width > 0 && bounds.height > 0 ? bounds : null;
	} catch {
		return null;
	}
}

export function stopInteractionCapture() {
	if (interactionCaptureCleanup) {
		interactionCaptureCleanup();
		setInteractionCaptureCleanup(null);
	}
}

export function stopWindowBoundsCapture() {
	if (windowBoundsCaptureInterval) {
		clearInterval(windowBoundsCaptureInterval);
		setWindowBoundsCaptureInterval(null);
	}
	stopActiveProbe?.();
	stopActiveProbe = undefined;
	setSelectedWindowBounds(null);
}

export function startWindowBoundsCapture() {
	stopWindowBoundsCapture();

	if (
		!["darwin", "win32", "linux"].includes(process.platform) ||
		!selectedSource?.id?.startsWith("window:")
	) {
		return;
	}

	const initialId = selectedSource.id;
	const trackWindow = process.platform === "win32" && Boolean(parseWindowId(initialId));
	const windowsProbe = createWindowsBoundsProbe();
	let retryAt = 0;
	let lastTick = Date.now();
	let active = true;
	let inFlight = false;
	stopActiveProbe = () => {
		active = false;
		windowsProbe.stop();
	};

	async function tick() {
		if (!active) return;
		const source = selectedSource;
		if (process.platform === "win32" && source?.id !== initialId) {
			startWindowBoundsCapture();
			return;
		}
		if (!source?.id?.startsWith("window:")) {
			setSelectedWindowBounds(null);
			return;
		}
		// Timers can pause during sleep. Invalidate the pre-gap position even
		// when a request is pending and its timeout has not fired yet.
		const now = Date.now();
		if (trackWindow && now - lastTick > WINDOW_BOUNDS_POLL_INTERVAL_MS) {
			setSelectedWindowBounds(null);
			retryAt = 0;
		}
		lastTick = now;
		if (inFlight || performance.now() < retryAt) return;
		inFlight = true;
		try {
			const bounds =
				process.platform === "darwin"
					? await resolveMacWindowBounds(source)
					: process.platform === "win32"
						? await windowsProbe.read(source)
						: await resolveLinuxWindowBounds(source);
			if (!active || selectedSource?.id !== source.id) return;
			if (trackWindow && Date.now() - now > WINDOW_BOUNDS_POLL_INTERVAL_MS && bounds) {
				setSelectedWindowBounds(null);
				return;
			}
			// Replace a stalled, previously responsive helper on the next tick. A fresh
			// helper cannot bypass backoff until it has returned valid bounds.
			if (trackWindow && !bounds && !windowsProbe.warmTimeout)
				retryAt = performance.now() + WINDOW_BOUNDS_POLL_INTERVAL_MS;
			setSelectedWindowBounds(bounds);
		} finally {
			inFlight = false;
		}
	}

	void tick();
	setWindowBoundsCaptureInterval(
		setInterval(
			tick,
			trackWindow ? WINDOWS_TRACKING_INTERVAL_MS : WINDOW_BOUNDS_POLL_INTERVAL_MS,
		),
	);
}
