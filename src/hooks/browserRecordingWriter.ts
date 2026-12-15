// The recorder emits another chunk after stop(). Keep writes ordered and wait
// for that last chunk before publishing. Stop capture if disk I/O falls behind.
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_STALL_MS = 15_000;
const FINAL_DRAIN_STALL_MS = 45_000;

export function createBrowserRecordingWriter(name: string, stop: () => void) {
	const api = window.electronAPI;
	let id: string | undefined;
	let pending = Promise.resolve();
	let queuedBytes = 0;
	let failed = false;
	let discarded = false;
	let stopping = false;
	let finishing = false;
	let abandoned = false;
	let rejectDrain: ((error: Error) => void) | undefined;
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	const clearWatchdog = () => {
		clearTimeout(watchdog);
		watchdog = undefined;
	};
	const interrupt = () => {
		if (stopping || discarded || abandoned) return;
		if (!finishing) clearWatchdog();
		stopping = true;
		stop();
	};
	// A quiet screen may take minutes to reach the byte limit on a stalled
	// disk. Only progress (never an additional queued blob) extends the timer.
	const abandon = () => {
		if (id)
			void api.abandonBrowserCapture(id).catch((error) => {
				console.warn("Could not flush interrupted recording", error);
			});
	};
	const watch = () => {
		clearWatchdog();
		if (discarded || abandoned) return;
		if (finishing) {
			watchdog = setTimeout(() => {
				abandoned = true;
				rejectDrain?.(new Error("Recording write stalled during finalization"));
				abandon();
			}, FINAL_DRAIN_STALL_MS);
		} else if (!stopping) watchdog = setTimeout(interrupt, MAX_STALL_MS);
	};
	return {
		write(blob: Blob) {
			if (discarded || failed || finishing || !blob.size) return;
			if (!queuedBytes) watch();
			queuedBytes += blob.size;
			pending = pending.then(async () => {
				try {
					if (discarded || failed || abandoned) return;
					id ??= await api.openBrowserCapture(name);
					if (abandoned) return abandon();
					for (
						let offset = 0;
						!discarded && !abandoned && offset < blob.size;
						offset += 4 * 1024 * 1024
					) {
						const data = await blob
							.slice(offset, offset + 4 * 1024 * 1024)
							.arrayBuffer();
						if (!discarded && !abandoned && (await api.appendBrowserCapture(id, data)))
							interrupt();
						if (offset + data.byteLength < blob.size || queuedBytes > blob.size)
							watch();
					}
				} catch (error) {
					console.error("Could not write recording chunk", error);
					failed = true;
					interrupt();
				} finally {
					queuedBytes -= blob.size;
					if (!queuedBytes) clearWatchdog();
				}
			});
			if (queuedBytes >= MAX_PENDING_BYTES) interrupt();
		},
		async discard() {
			discarded = true;
			clearWatchdog();
			if (!id) await pending;
			if (id) await api.closeBrowserCapture(id, true);
		},
		async finish() {
			finishing = true;
			try {
				await Promise.race([
					pending,
					new Promise<never>((_, reject) => {
						rejectDrain = reject;
						watch();
					}),
				]);
			} finally {
				clearWatchdog();
				rejectDrain = undefined;
			}
			if (!id) throw new Error("Recording could not be written");
			const result = await api.closeBrowserCapture(id, false);
			return { ...result, interrupted: failed || stopping };
		},
	};
}
