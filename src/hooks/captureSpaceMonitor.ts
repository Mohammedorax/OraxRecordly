import { LOW_FREE_BYTES_WARNING, MIN_FREE_BYTES_FOR_CAPTURE } from "@/lib/diskSpace";
import { checkCaptureDiskSpace } from "@/lib/diskSpaceGuard";

// Browser captures need a remux copy. The writer independently enforces
// its own reserve in the main process even if the HUD is suspended.
export function monitorCaptureSpace(
	bytesRecorded: () => number | null,
	onWarning: (availableBytes: number) => void,
	onStop: () => void,
	onSample?: (availableBytes: number | null) => void,
) {
	let alive = true;
	let warned = false;
	let timeout: ReturnType<typeof setTimeout>;
	let lastSample = Date.now();
	let previous = bytesRecorded() ?? 0;
	async function sample() {
		const { availableBytes } = await checkCaptureDiskSpace();
		if (!alive) return;
		onSample?.(Number.isFinite(availableBytes) ? availableBytes : null);
		const now = Date.now();
		const bytes = bytesRecorded();
		const rate =
			bytes === null
				? 0
				: (Math.max(0, bytes - previous) * 1000) / Math.max(now - lastSample, 1);
		previous = bytes ?? 0;
		lastSample = now;
		if (availableBytes !== null && Number.isFinite(availableBytes)) {
			const remaining = availableBytes - (bytes ?? 0) * 1.05;
			if (remaining < (bytes === null ? MIN_FREE_BYTES_FOR_CAPTURE : 256 * 1024 ** 2)) {
				onStop();
				return;
			}
			if (!warned && remaining < Math.max(LOW_FREE_BYTES_WARNING, rate * 2.05 * 60)) {
				warned = true;
				onWarning(availableBytes);
			}
		}
		timeout = setTimeout(sample, 5000);
	}
	timeout = setTimeout(sample, 5000);
	return () => {
		alive = false;
		clearTimeout(timeout);
	};
}
