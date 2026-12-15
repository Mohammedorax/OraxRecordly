// The recorder emits another chunk after stop(). Keep writes ordered and wait
// for that last chunk before publishing. Stop capture if disk I/O falls behind.
const MAX_PENDING_BYTES = 64 * 1024 * 1024;

export function createBrowserRecordingWriter(name: string, stop: () => void) {
	const api = window.electronAPI;
	let id: string | undefined;
	let pending = Promise.resolve();
	let queuedBytes = 0;
	let failed = false;
	let discarded = false;
	let stopping = false;
	const interrupt = () => {
		if (stopping || discarded) return;
		stopping = true;
		stop();
	};
	return {
		write(blob: Blob) {
			if (discarded || failed) return;
			queuedBytes += blob.size;
			pending = pending.then(async () => {
				try {
					if (discarded || failed) return;
					id ??= await api.openBrowserCapture(name);
					for (
						let offset = 0;
						!discarded && offset < blob.size;
						offset += 4 * 1024 * 1024
					) {
						const data = await blob
							.slice(offset, offset + 4 * 1024 * 1024)
							.arrayBuffer();
						if (!discarded && (await api.appendBrowserCapture(id, data))) interrupt();
					}
				} catch (error) {
					console.error("Could not write recording chunk", error);
					failed = true;
					interrupt();
				} finally {
					queuedBytes -= blob.size;
				}
			});
			if (queuedBytes >= MAX_PENDING_BYTES) interrupt();
		},
		async discard() {
			discarded = true;
			if (!id) await pending;
			if (id) await api.closeBrowserCapture(id, true);
		},
		async finish() {
			await pending;
			if (!id) throw new Error("Recording could not be written");
			const result = await api.closeBrowserCapture(id, false);
			return { ...result, interrupted: failed || stopping };
		},
	};
}
