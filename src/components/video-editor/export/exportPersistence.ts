import { translateForActiveLocale } from "@/contexts/I18nContext";

export interface PendingExportSave {
	fileName: string;
	expected?: Parameters<Window["electronAPI"]["finalizeExportedVideo"]>[0]["expected"];
	arrayBuffer?: ArrayBuffer;
	tempFilePath?: string;
	captionSidecar?: {
		format: "srt" | "vtt" | "both";
		cues: Array<{
			startMs: number;
			endMs: number;
			text: string;
		}>;
	};
}

const EXPORT_BLOB_STREAM_CHUNK_BYTES = 16 * 1024 * 1024;

/** Once a render is on disk, a rejected IPC invocation must not trigger
 * a second write or a multi-GB allocation. Keep the original for Save Again. */
export async function finalizeRenderedFile(
	options: Parameters<Window["electronAPI"]["finalizeExportedVideo"]>[0],
): ReturnType<Window["electronAPI"]["finalizeExportedVideo"]> {
	try {
		return await window.electronAPI.finalizeExportedVideo(options);
	} catch (error) {
		return { success: false, message: error instanceof Error ? error.message : String(error) };
	}
}

export async function streamExportBlobToTempFile(
	blob: Blob,
	extension: string,
	cancelled?: () => boolean,
): Promise<string | null> {
	if (
		typeof window === "undefined" ||
		!window.electronAPI?.openExportStream ||
		!window.electronAPI?.writeExportStreamChunk ||
		!window.electronAPI?.closeExportStream
	) {
		return null;
	}

	const openResult = await window.electronAPI.openExportStream({ extension });
	if (!openResult.success || !openResult.streamId || !openResult.tempPath) {
		throw new Error(
			openResult.error ||
				translateForActiveLocale(
					"editor.export.streamOpenFailed",
					"Failed to open export stream",
				),
		);
	}

	const { streamId } = openResult;
	let position = 0;
	try {
		while (position < blob.size) {
			if (cancelled?.()) throw new Error("Export cancelled");
			const chunk = blob.slice(position, position + EXPORT_BLOB_STREAM_CHUNK_BYTES);
			const chunkBuffer = await chunk.arrayBuffer();
			const writeResult = await window.electronAPI.writeExportStreamChunk(
				streamId,
				position,
				new Uint8Array(chunkBuffer),
			);
			if (!writeResult.success) {
				throw new Error(
					writeResult.error ||
						translateForActiveLocale(
							"editor.export.streamWriteFailed",
							"Failed to write export stream chunk",
						),
				);
			}
			position += chunkBuffer.byteLength;
		}

		const closeResult = await window.electronAPI.closeExportStream(streamId);
		if (!closeResult.success || !closeResult.tempPath) {
			throw new Error(
				closeResult.error ||
					translateForActiveLocale(
						"editor.export.streamCloseFailed",
						"Failed to close export stream",
					),
			);
		}
		return closeResult.tempPath;
	} catch (error) {
		try {
			await window.electronAPI.closeExportStream(streamId, { abort: true });
		} catch {
			// Best-effort cleanup; preserve the original error.
		}
		throw error;
	}
}

export async function saveExportBlob(
	blob: Blob,
	fileName: string,
	outputPath: string | null = null,
	captionSidecar?: PendingExportSave["captionSidecar"],
	saveDirectory: string | null = null,
	cancelled?: () => boolean,
	expected?: PendingExportSave["expected"],
) {
	const extension = fileName.split(".").pop()?.toLowerCase() || "bin";
	const hasExportStreamApi =
		typeof window !== "undefined" &&
		typeof window.electronAPI?.openExportStream === "function" &&
		typeof window.electronAPI?.writeExportStreamChunk === "function" &&
		typeof window.electronAPI?.closeExportStream === "function";
	let streamError: unknown = null;

	try {
		const tempFilePath = await streamExportBlobToTempFile(blob, extension, cancelled);
		if (tempFilePath) {
			if (cancelled?.()) {
				await window.electronAPI.discardExportedTemp(tempFilePath);
				throw new Error("Export cancelled");
			}
			return {
				saveResult: await finalizeRenderedFile({
					expected,
					tempPath: tempFilePath,
					fileName,
					outputPath,
					saveDirectory,
					captionSidecar,
				}),
				pendingSave: {
					fileName,
					tempFilePath,
					captionSidecar,
					expected,
				} satisfies PendingExportSave,
			};
		}
	} catch (error) {
		if (cancelled?.()) throw error;
		streamError = error;
		console.warn("[export] Temp-file blob save failed", error);
	}

	if (!canUseInMemoryExportSaveFallback({ blobSize: blob.size, extension, hasExportStreamApi })) {
		const message = describeBlockedInMemoryExportSave({ blobSize: blob.size, extension });
		console.error("[export] Refusing in-memory blob save fallback", {
			fileName,
			blobSize: blob.size,
			extension,
			hasExportStreamApi,
			streamError,
		});
		throw new Error(message);
	}

	console.warn("[export] Falling back to in-memory blob save", {
		fileName,
		blobSize: blob.size,
		extension,
		hasExportStreamApi,
	});
	const arrayBuffer = await blob.arrayBuffer();
	if (cancelled?.()) throw new Error("Export cancelled");
	return {
		saveResult: outputPath
			? await window.electronAPI.writeExportedVideoToPath(
					arrayBuffer,
					outputPath,
					captionSidecar,
				)
			: await window.electronAPI.saveExportedVideo(arrayBuffer, fileName, captionSidecar),
		pendingSave: { fileName, arrayBuffer, captionSidecar } satisfies PendingExportSave,
	};
}

export async function writeSmokeExportReport(
	outputPath: string | null,
	report: Record<string, unknown>,
): Promise<void> {
	if (!outputPath || typeof window === "undefined") return;

	try {
		const reportBytes = new TextEncoder().encode(JSON.stringify(report, null, 2));
		const reportBuffer = reportBytes.buffer.slice(
			reportBytes.byteOffset,
			reportBytes.byteOffset + reportBytes.byteLength,
		) as ArrayBuffer;
		await window.electronAPI.writeExportedVideoToPath(
			reportBuffer,
			`${outputPath}.report.json`,
		);
	} catch (error) {
		console.error("[smoke-export] Failed to write report", error);
	}
}

import {
	canUseInMemoryExportSaveFallback,
	describeBlockedInMemoryExportSave,
} from "@/lib/exporter/exportSavePolicy";
