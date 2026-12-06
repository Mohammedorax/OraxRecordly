import type { ChildProcessByStdio } from "node:child_process";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { OpenDialogOptions, SaveDialogOptions, WebContents } from "electron";
import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from "electron";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";
import { acquireExportActivity, releaseExportActivity } from "../../exportPowerGuard";
import { ensureExportDirectory, resolveAvailableExportPath } from "../export/exportDirectory";
import {
	cleanupAllExportStreams,
	closeExportStream,
	discardOwnedExportPath,
	isOwnedExportPath,
	moveOwnedExportPath,
	openExportStream,
	registerOwnedExportPath,
	releaseOwnedExportPath,
	replaceOwnedExportPath,
	withOwnedExportPath,
	writeToExportStream,
} from "../export/exportStream";
import {
	ExportWorkingFolderUnavailable,
	findExportWorkingRoot,
	getExportWorkingDirectory,
	getExportWorkingDirectorySettings,
	setExportWorkingFolder,
} from "../export/exportWorkingDirectory";
import {
	enqueueNativeVideoExportFrameWrite,
	enqueueNativeVideoExportFrameWrites,
	exportNativeStaticLayoutVideo,
	flushNativeVideoExportPendingWriteRequests,
	getExportHardwareInfo,
	getNativeExportCapabilities,
	getNativeVideoExportMaxQueuedWriteBytes,
	getNativeVideoExportSessionError,
	isHardwareAcceleratedVideoEncoder,
	isIgnorableNativeVideoExportStreamError,
	muxExportedVideoAudioBuffer,
	muxNativeVideoExportAudio,
	type NativeStaticLayoutExportOptions,
	type NativeVideoExportSession,
	nativeStaticLayoutExportSessions,
	nativeVideoExportSessions,
	probeNativeVideoMetadata,
	removeTemporaryExportFile,
	resolveNativeVideoEncoder,
	sendNativeVideoExportWriteFrameResult,
	settleNativeVideoExportWriteFrameRequest,
} from "../export/native-video";
import { resolveNativeAudioOverlay } from "../export/nativeAudioOverlay";
import { getFfmpegBinaryPath } from "../ffmpeg/binary";
import {
	buildNativeH264StreamExportArgs,
	buildNativeVideoExportArgs,
	getNativeVideoInputByteSize,
	type NativeExportEncodingMode,
	type NativeVideoExportFinishOptions,
} from "../nativeVideoExport";
import {
	isAllowedLocalReadPath,
	isPathInsideDirectory,
	resolveApprovedLocalMediaPath,
} from "../project/manager";
import { approveUserPath, getRecordingsDir } from "../utils";
import {
	type CaptionSidecarPayload,
	parseCaptionSidecarPayload,
	withCaptionSidecarMessage,
	writeCaptionSidecarsBestEffort,
} from "./exportCaptionSidecars";

function getPartialExportDestinationPath(destinationPath: string) {
	const parsed = path.parse(destinationPath);
	const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	return path.join(parsed.dir, `.recordly-partial-${parsed.name}-${suffix}${parsed.ext}`);
}

const MAX_IN_MEMORY_EXPORT_BYTES = 0x7fffffff;

function getInMemoryExportTooLargeMessage(byteLength: number) {
	if (byteLength <= MAX_IN_MEMORY_EXPORT_BYTES) {
		return null;
	}

	return "Export is too large for the legacy in-memory save path. Please retry with temp-file streaming enabled.";
}

export async function moveExportedTempFile(tempPath: string, destinationPath: string) {
	await fs.mkdir(path.dirname(destinationPath), { recursive: true });
	try {
		await fs.rename(tempPath, destinationPath);
		return;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTEMPTY" && code !== "EEXIST") {
			throw error;
		}
		// Cross-device or Windows permission quirks — fall back to copy + unlink so
		// exporting to a different volume still works.
	}

	const partialDestinationPath = getPartialExportDestinationPath(destinationPath);
	try {
		await fs.copyFile(tempPath, partialDestinationPath);
		try {
			await fs.rename(partialDestinationPath, destinationPath);
		} catch (renameError) {
			const code = (renameError as NodeJS.ErrnoException).code;
			if (code !== "EEXIST" && code !== "EPERM") {
				throw renameError;
			}

			const backupDestinationPath = getPartialExportDestinationPath(destinationPath);
			let movedExistingDestination = false;
			try {
				await fs.rename(destinationPath, backupDestinationPath);
				movedExistingDestination = true;
			} catch (backupError) {
				if ((backupError as NodeJS.ErrnoException).code !== "ENOENT") {
					throw backupError;
				}
			}

			try {
				await fs.rename(partialDestinationPath, destinationPath);
			} catch (replaceError) {
				if (movedExistingDestination) {
					await fs.rename(backupDestinationPath, destinationPath).catch(() => undefined);
				}
				throw replaceError;
			}

			if (movedExistingDestination) {
				await fs.rm(backupDestinationPath, { force: true }).catch((cleanupError) => {
					console.warn(
						`[export] Failed to remove backup file after replace (${backupDestinationPath}):`,
						cleanupError,
					);
				});
			}
		}
		try {
			await fs.rm(tempPath, { force: true });
		} catch (unlinkError) {
			// Copy succeeded, so the export itself is safe; surface the leaked temp
			// path instead of silently swallowing the failure so operators can
			// reclaim disk space manually if the OS temp reaper misses it.
			console.warn(
				`[export] Failed to remove temp file after cross-volume copy (${tempPath}):`,
				unlinkError,
			);
		}
	} catch (error) {
		await fs.rm(partialDestinationPath, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function resolveAllowedReadableFilePath(
	filePath: string,
	label: string,
	options: { mediaOnly?: boolean } = {},
) {
	if (typeof filePath !== "string" || filePath.trim().length === 0) {
		throw new Error(`${label} requires a file path`);
	}

	if (options.mediaOnly ?? true) {
		const resolvedMediaPath = await resolveApprovedLocalMediaPath(filePath);
		if (!resolvedMediaPath) {
			throw new Error(`${label} is not an approved readable media file`);
		}

		return resolvedMediaPath;
	}

	const resolvedPath = path.resolve(filePath);
	if (!isAllowedLocalReadPath(resolvedPath)) {
		throw new Error(`${label} is not approved for local reads`);
	}

	const realPath = await fs.realpath(resolvedPath).catch(() => null);
	if (!realPath) {
		throw new Error(`${label} does not exist`);
	}

	const stat = await fs.stat(realPath).catch(() => null);
	if (!stat?.isFile()) {
		throw new Error(`${label} is not a readable file`);
	}

	if (!isAllowedLocalReadPath(realPath)) {
		throw new Error(`${label} is not approved for local reads`);
	}

	return realPath;
}

async function sanitizeNativeStaticLayoutExportOptions(
	options: NativeStaticLayoutExportOptions,
): Promise<NativeStaticLayoutExportOptions> {
	if (
		options.sessionId !== undefined &&
		!/^recordly-static-layout-\d+-[a-z0-9]{1,8}$/.test(options.sessionId)
	) {
		throw new Error("Invalid native static layout export session ID");
	}
	const sanitized: NativeStaticLayoutExportOptions = {
		...options,
		inputPath: await resolveAllowedReadableFilePath(options.inputPath, "Native input"),
	};
	const mutableOptions = sanitized as unknown as Record<string, unknown>;

	for (const [field, label] of [
		["backgroundImagePath", "Native background image"],
		["cursorAtlasPath", "Native cursor atlas"],
	] as const) {
		const value = mutableOptions[field];
		if (typeof value === "string" && value.trim().length > 0) {
			mutableOptions[field] = await resolveAllowedReadableFilePath(value, label);
		} else if (value === "" || value === undefined) {
			mutableOptions[field] = null;
		} else if (value !== null) {
			throw new Error(`${label} must be a file path`);
		}
	}

	for (const [field, label] of [
		["cursorTelemetryPath", "Native cursor telemetry"],
		["cursorAtlasMetadataPath", "Native cursor atlas metadata"],
		["zoomTelemetryPath", "Native zoom telemetry"],
		["timelineMapPath", "Native timeline map"],
	] as const) {
		const value = mutableOptions[field];
		if (typeof value === "string" && value.trim().length > 0) {
			mutableOptions[field] = await resolveAllowedReadableFilePath(value, label, {
				mediaOnly: false,
			});
		} else if (value === "" || value === undefined) {
			mutableOptions[field] = null;
		} else if (value !== null) {
			throw new Error(`${label} must be a file path`);
		}
	}

	if (options.audioOverlay !== undefined) {
		sanitized.audioOverlay = await resolveNativeAudioOverlay(
			options.audioOverlay,
			options.durationSec,
			resolveAllowedReadableFilePath,
		);
	}
	const audioOptions = sanitized.audioOptions;
	if (audioOptions?.audioSourcePath) {
		sanitized.audioOptions = {
			...audioOptions,
			audioSourcePath: await resolveAllowedReadableFilePath(
				audioOptions.audioSourcePath,
				"Native audio source",
			),
		};
	}

	return sanitized;
}

const watchedExportRenderers = new WeakSet<WebContents>();

function watchExportRenderer(sender: WebContents): number {
	const rendererId = sender.id;
	if (!watchedExportRenderers.has(sender)) {
		watchedExportRenderers.add(sender);
		sender.once("destroyed", () => void cleanupAllExportStreams(rendererId));
	}
	return rendererId;
}

async function registerRendererExportPath(
	sender: WebContents,
	rendererId: number,
	tempPath: string,
	workspaceJournal?: string,
): Promise<void> {
	if (!(await findExportWorkingRoot(tempPath)))
		throw new Error("Output is outside the export temp directory");
	await registerOwnedExportPath(
		tempPath,
		{ rendererId, sessionDir: workspaceJournal ? path.dirname(tempPath) : undefined },
		workspaceJournal,
	);
	if (sender.isDestroyed()) {
		await discardOwnedExportPath(tempPath);
		throw new Error("Export window closed");
	}
}

export function registerExportHandlers() {
	ipcMain.handle(
		"native-video-export-start",
		async (
			event,
			options: {
				width: number;
				height: number;
				frameRate: number;
				bitrate: number;
				encodingMode: NativeExportEncodingMode;
				inputMode?: "rawvideo" | "h264-stream";
			},
		) => {
			try {
				if (options.width % 2 !== 0 || options.height % 2 !== 0) {
					throw new Error("Native export requires even output dimensions");
				}

				const ffmpegPath = getFfmpegBinaryPath();
				const inputMode = options.inputMode ?? "rawvideo";
				const sessionId = `recordly-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
				const outputPath = path.join(await getExportWorkingDirectory(), `${sessionId}.mp4`);

				let encoderName: string;
				let ffmpegArgs: string[];

				if (inputMode === "h264-stream") {
					// Pre-encoded H.264 Annex B from browser VideoEncoder — just stream-copy into MP4
					encoderName = "h264-stream-copy";
					ffmpegArgs = buildNativeH264StreamExportArgs({
						frameRate: options.frameRate,
						outputPath,
					});
				} else {
					encoderName = await resolveNativeVideoEncoder(ffmpegPath, options.encodingMode);
					ffmpegArgs = buildNativeVideoExportArgs(encoderName, options, outputPath);
				}

				const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs, {
					...HIDDEN_WINDOW_OPTIONS,
					stdio: ["pipe", "ignore", "pipe"],
				}) as ChildProcessByStdio<Writable, null, Readable>;
				// For rawvideo, frames are a fixed RGBA size. For h264-stream, chunks are variable.
				const inputByteSize =
					inputMode === "rawvideo"
						? getNativeVideoInputByteSize(options.width, options.height)
						: 0;

				const session: NativeVideoExportSession = {
					ffmpegProcess,
					outputPath,
					inputByteSize,
					inputMode,
					maxQueuedWriteBytes:
						inputMode === "h264-stream"
							? 32 * 1024 * 1024
							: getNativeVideoExportMaxQueuedWriteBytes(inputByteSize),
					stderrOutput: "",
					encoderName,
					processError: null,
					stdinError: null,
					terminating: false,
					writeSequence: Promise.resolve(),
					sender: event.sender,
					pendingWriteRequestIds: new Set<number>(),
					completionPromise: new Promise<void>((resolve, reject) => {
						ffmpegProcess.once("error", (error) => {
							const processError =
								error instanceof Error ? error : new Error(String(error));
							if (session.terminating) {
								resolve();
								return;
							}

							session.processError = processError;
							reject(processError);
						});
						ffmpegProcess.stdin.once("error", (error) => {
							const stdinError =
								error instanceof Error ? error : new Error(String(error));
							if (
								session.terminating &&
								isIgnorableNativeVideoExportStreamError(stdinError)
							) {
								return;
							}

							session.stdinError = stdinError;
						});
						ffmpegProcess.once("close", (code, signal) => {
							if (session.terminating) {
								resolve();
								return;
							}

							if (code === 0) {
								resolve();
								return;
							}

							reject(
								new Error(
									getNativeVideoExportSessionError(
										session,
										`FFmpeg exited with code ${code ?? "unknown"}${signal ? ` (signal ${signal})` : ""}`,
									),
								),
							);
						});
					}),
				};
				void session.completionPromise.catch(() => undefined);

				ffmpegProcess.stderr.on("data", (chunk: Buffer) => {
					session.stderrOutput += chunk.toString();
				});

				nativeVideoExportSessions.set(sessionId, session);
				acquireExportActivity(`native:${sessionId}`);

				console.log(
					`[native-export] Started ${isHardwareAcceleratedVideoEncoder(encoderName) ? "hardware" : "software"} session ${sessionId} with ${encoderName}`,
				);

				return {
					success: true,
					sessionId,
					encoderName,
				};
			} catch (error) {
				console.error(
					"[native-export] Failed to start native video export session:",
					error,
				);
				return {
					success: false,
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle("probe-native-video-metadata", async (_, filePath: string) => {
		try {
			if (typeof filePath !== "string" || filePath.trim().length === 0) {
				throw new Error("Native metadata probe requires a file path");
			}

			const resolvedFilePath = await resolveAllowedReadableFilePath(
				filePath,
				"Native metadata probe",
			);
			const metadata = await probeNativeVideoMetadata(
				getFfmpegBinaryPath(),
				resolvedFilePath,
			);
			return {
				success: true,
				metadata,
			};
		} catch (error) {
			console.warn("[probe-native-video-metadata] Failed:", error);
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	});

	ipcMain.handle("get-native-export-capabilities", async () => {
		try {
			return {
				success: true,
				capabilities: await getNativeExportCapabilities(),
			};
		} catch (error) {
			console.warn("[native-export-capabilities] Failed:", error);
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	});

	ipcMain.handle("get-export-hardware-info", async () => {
		try {
			return {
				success: true,
				hardware: await getExportHardwareInfo(),
			};
		} catch (error) {
			console.warn("[export-hardware-info] Failed:", error);
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	});

	ipcMain.handle(
		"native-static-layout-export",
		async (event, options: NativeStaticLayoutExportOptions) => {
			try {
				const rendererId = watchExportRenderer(event.sender);
				if (!options || typeof options.inputPath !== "string") {
					throw new Error("Native static layout export requires an input path");
				}
				const sanitizedOptions = await sanitizeNativeStaticLayoutExportOptions(options);

				const result = await exportNativeStaticLayoutVideo(
					getFfmpegBinaryPath(),
					sanitizedOptions,
					(progress) => {
						if (event.sender.isDestroyed()) {
							return;
						}

						event.sender.send("native-static-layout-export-progress", progress);
					},
				);
				await registerRendererExportPath(
					event.sender,
					rendererId,
					result.outputPath,
					result.workspaceJournal,
				);
				const primaryBackend = result.metrics.chunks[0]?.backend;
				return {
					success: true,
					tempPath: result.outputPath,
					encoderName:
						primaryBackend === "source-video-copy"
							? "source-video-copy"
							: primaryBackend === "cpu-static-composite"
								? "static-layout-libx264"
								: primaryBackend === "nvidia-cuda-compositor"
									? "nvidia-cuda-compositor"
									: primaryBackend === "windows-d3d11-compositor"
										? "windows-d3d11-compositor"
										: result.metrics.chunkCount > 1
											? "chunked-h264-nvenc"
											: "static-layout-h264-nvenc",
					metrics: result.metrics,
				};
			} catch (error) {
				console.warn("[native-static-layout-export] Failed:", error);
				return {
					success: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
	);

	ipcMain.handle("native-static-layout-export-cancel", async (_, sessionId: string) => {
		const session = nativeStaticLayoutExportSessions.get(sessionId);
		if (!session) {
			return { success: true };
		}

		session.terminating = true;
		try {
			session.currentProcess?.kill("SIGKILL");
		} catch {
			// Process may already be closed.
		}

		return { success: true };
	});

	ipcMain.on(
		"native-video-export-write-frames-async",
		(
			event,
			payload: {
				sessionId: string;
				requestId: number;
				frameDataList: Uint8Array[];
			},
		) => {
			const sessionId = payload?.sessionId;
			const requestId = payload?.requestId;
			const frameDataList = payload?.frameDataList;

			if (
				typeof sessionId !== "string" ||
				typeof requestId !== "number" ||
				!Array.isArray(frameDataList) ||
				frameDataList.length === 0
			) {
				return;
			}

			const session = nativeVideoExportSessions.get(sessionId);
			if (!session) {
				sendNativeVideoExportWriteFrameResult(event.sender, sessionId, requestId, {
					success: false,
					error: "Invalid native export session",
				});
				return;
			}

			session.sender = event.sender;
			session.pendingWriteRequestIds.add(requestId);

			if (session.terminating) {
				settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
					success: false,
					error: "Native video export session was cancelled",
				});
				return;
			}

			if (
				session.inputMode !== "h264-stream" &&
				frameDataList.some((frameData) => frameData.byteLength !== session.inputByteSize)
			) {
				settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
					success: false,
					error: "Native video export batch contained invalid frame sizes",
				});
				return;
			}

			void enqueueNativeVideoExportFrameWrites(session, frameDataList)
				.then(() => {
					settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
						success: true,
					});
				})
				.catch((error) => {
					session.stdinError = error instanceof Error ? error : new Error(String(error));
					settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
						success: false,
						error: getNativeVideoExportSessionError(
							session,
							session.stdinError.message,
						),
					});
				});
		},
	);

	ipcMain.on(
		"native-video-export-write-frame-async",
		(
			event,
			payload: {
				sessionId: string;
				requestId: number;
				frameData: Uint8Array;
			},
		) => {
			const sessionId = payload?.sessionId;
			const requestId = payload?.requestId;
			const frameData = payload?.frameData;

			if (typeof sessionId !== "string" || typeof requestId !== "number" || !frameData) {
				return;
			}

			const session = nativeVideoExportSessions.get(sessionId);
			if (!session) {
				sendNativeVideoExportWriteFrameResult(event.sender, sessionId, requestId, {
					success: false,
					error: "Invalid native export session",
				});
				return;
			}

			session.sender = event.sender;
			session.pendingWriteRequestIds.add(requestId);

			if (session.terminating) {
				settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
					success: false,
					error: "Native video export session was cancelled",
				});
				return;
			}

			if (
				session.inputMode !== "h264-stream" &&
				frameData.byteLength !== session.inputByteSize
			) {
				settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
					success: false,
					error: `Native video export expected ${session.inputByteSize} bytes per frame but received ${frameData.byteLength}`,
				});
				return;
			}

			void enqueueNativeVideoExportFrameWrite(session, frameData)
				.then(() => {
					settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
						success: true,
					});
				})
				.catch((error) => {
					session.stdinError = error instanceof Error ? error : new Error(String(error));
					settleNativeVideoExportWriteFrameRequest(sessionId, session, requestId, {
						success: false,
						error: getNativeVideoExportSessionError(
							session,
							session.stdinError.message,
						),
					});
				});
		},
	);

	ipcMain.handle(
		"native-video-export-finish",
		async (event, sessionId: string, options?: NativeVideoExportFinishOptions) => {
			const session = nativeVideoExportSessions.get(sessionId);
			if (!session) {
				return { success: false, error: "Invalid native export session" };
			}

			try {
				const rendererId = watchExportRenderer(event.sender);
				await session.writeSequence;
				if (
					!session.ffmpegProcess.stdin.destroyed &&
					!session.ffmpegProcess.stdin.writableEnded
				) {
					session.ffmpegProcess.stdin.end();
				}
				await session.completionPromise;

				const finalized = await muxNativeVideoExportAudio(
					session.outputPath,
					options ?? {},
				);
				nativeVideoExportSessions.delete(sessionId);
				releaseExportActivity(`native:${sessionId}`);
				// Register the finalized path so only app-produced paths can flow back
				// through finalize-exported-video / discard-exported-temp.
				await registerRendererExportPath(event.sender, rendererId, finalized.outputPath);
				if (finalized.outputPath !== session.outputPath) {
					// muxNativeVideoExportAudio removes the intermediate on success, but
					// clear our registry entry defensively in case a future refactor
					// changes that contract.
					await releaseOwnedExportPath(session.outputPath);
				}

				// Return a temp path instead of reading the file back into memory so we
				// never hit V8's per-ArrayBuffer limit on >2 GiB exports. The renderer
				// uses finalize-exported-video to move the file to its final path.
				return {
					success: true,
					tempPath: finalized.outputPath,
					encoderName: session.encoderName,
					metrics: finalized.metrics,
				};
			} catch (error) {
				flushNativeVideoExportPendingWriteRequests(sessionId, session, String(error));
				nativeVideoExportSessions.delete(sessionId);
				releaseExportActivity(`native:${sessionId}`);
				await removeTemporaryExportFile(session.outputPath);
				const finalizedSuffix = session.outputPath.replace(/\.mp4$/, "-final.mp4");
				await removeTemporaryExportFile(finalizedSuffix);
				return {
					success: false,
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle(
		"mux-exported-video-audio-from-path",
		async (event, videoPath: string, options?: NativeVideoExportFinishOptions) => {
			if (typeof videoPath !== "string" || !isOwnedExportPath(videoPath)) {
				return {
					success: false,
					error: "Video path is not an app-managed export temp",
				};
			}
			try {
				const mux = await withOwnedExportPath(videoPath, async () => {
					const finalized = await muxNativeVideoExportAudio(videoPath, options ?? {});
					// muxNativeVideoExportAudio removes the intermediate on success, so
					// transfer ownership to the replacement before letting cleanup run.
					if (finalized.outputPath !== videoPath) {
						await replaceOwnedExportPath(videoPath, finalized.outputPath);
					}
					return finalized;
				});
				if (!mux)
					return {
						success: false,
						error: "Export temp is in use or no longer available",
					};
				const finalized = mux.result;
				if (event.sender.isDestroyed()) {
					await discardOwnedExportPath(finalized.outputPath);
					throw new Error("Export window closed");
				}
				return {
					success: true,
					tempPath: finalized.outputPath,
					metrics: finalized.metrics,
				};
			} catch (error) {
				// Only clean up the input path if it is still an owned temp (i.e.
				// muxNativeVideoExportAudio failed before consuming it).
				if (isOwnedExportPath(videoPath)) {
					await discardOwnedExportPath(videoPath).catch((cleanupError) => {
						console.warn(
							"[export] Could not remove failed audio mux input",
							cleanupError,
						);
					});
				}
				return { success: false, error: String(error) };
			}
		},
	);

	ipcMain.handle(
		"mux-exported-video-audio",
		async (event, videoData: ArrayBuffer, options?: NativeVideoExportFinishOptions) => {
			try {
				const rendererId = watchExportRenderer(event.sender);
				const sizeError = getInMemoryExportTooLargeMessage(videoData.byteLength);
				if (sizeError) {
					return {
						success: false,
						error: sizeError,
					};
				}

				const result = await muxExportedVideoAudioBuffer(videoData, options ?? {});
				// Register the muxed output so finalize-exported-video / discard-
				// exported-temp accept it. Returning a temp path (instead of the
				// muxed bytes) keeps us off Node's >2 GiB fs.readFile cap and
				// avoids a redundant copy through the renderer.
				await registerRendererExportPath(event.sender, rendererId, result.outputPath);
				return {
					success: true,
					tempPath: result.outputPath,
					metrics: result.metrics,
				};
			} catch (error) {
				return {
					success: false,
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle("export-stream-open", async (event, options?: { extension?: string }) => {
		try {
			const rendererId = watchExportRenderer(event.sender);
			const result = await openExportStream(options, rendererId);
			if (event.sender.isDestroyed()) {
				await closeExportStream(result.streamId, { abort: true });
				return { success: false, error: "Export window closed" };
			}
			acquireExportActivity(`stream:${result.streamId}`);
			return { success: true, streamId: result.streamId, tempPath: result.tempPath };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});

	ipcMain.handle(
		"export-stream-write",
		async (_event, streamId: string, position: number, chunk: Uint8Array) => {
			try {
				await writeToExportStream(streamId, position, chunk);
				return { success: true };
			} catch (error) {
				return { success: false, error: String(error) };
			}
		},
	);

	ipcMain.handle(
		"export-stream-close",
		async (_event, streamId: string, options?: { abort?: boolean }) => {
			try {
				const result = await closeExportStream(streamId, options);
				return {
					success: true,
					tempPath: result.tempPath,
					bytesWritten: result.bytesWritten,
				};
			} catch (error) {
				return { success: false, error: String(error) };
			}
		},
	);

	ipcMain.handle("native-video-export-cancel", async (_, sessionId: string) => {
		const session = nativeVideoExportSessions.get(sessionId);
		if (!session) {
			return { success: true };
		}

		session.terminating = true;
		nativeVideoExportSessions.delete(sessionId);
		releaseExportActivity(`native:${sessionId}`);
		flushNativeVideoExportPendingWriteRequests(
			sessionId,
			session,
			"Native video export session was cancelled",
		);

		try {
			if (
				!session.ffmpegProcess.stdin.destroyed &&
				!session.ffmpegProcess.stdin.writableEnded
			) {
				session.ffmpegProcess.stdin.destroy();
			}
		} catch {
			// Stream may already be closed.
		}

		try {
			session.ffmpegProcess.kill("SIGKILL");
		} catch {
			// Process may already be closed.
		}

		await session.completionPromise.catch(() => undefined);
		await removeTemporaryExportFile(session.outputPath);
		return { success: true };
	});

	ipcMain.handle(
		"save-exported-video",
		async (
			event,
			videoData: ArrayBuffer,
			fileName: string,
			captionSidecar?: CaptionSidecarPayload,
		) => {
			try {
				const sidecarPayload = parseCaptionSidecarPayload(captionSidecar);
				const sizeError = getInMemoryExportTooLargeMessage(videoData.byteLength);
				if (sizeError) {
					return {
						success: false,
						message: sizeError,
						error: sizeError,
					};
				}

				// Determine file type from extension
				const isGif = fileName.toLowerCase().endsWith(".gif");
				const filters = isGif
					? [{ name: "GIF Image", extensions: ["gif"] }]
					: [{ name: "MP4 Video", extensions: ["mp4"] }];
				const parentWindow = BrowserWindow.fromWebContents(event.sender);
				const saveDialogOptions: SaveDialogOptions = {
					title: isGif ? "Save Exported GIF" : "Save Exported Video",
					defaultPath: path.join(app.getPath("downloads"), fileName),
					filters,
					properties: ["createDirectory", "showOverwriteConfirmation"],
				};

				const result = parentWindow
					? await dialog.showSaveDialog(parentWindow, saveDialogOptions)
					: await dialog.showSaveDialog(saveDialogOptions);

				if (result.canceled || !result.filePath) {
					return {
						success: false,
						canceled: true,
						message: "Export canceled",
					};
				}

				await fs.writeFile(result.filePath, Buffer.from(videoData));
				const captionSidecarResult = await writeCaptionSidecarsBestEffort(
					result.filePath,
					sidecarPayload,
				);
				approveUserPath(result.filePath);

				return {
					success: true,
					path: result.filePath,
					message: withCaptionSidecarMessage(
						"Video exported successfully",
						captionSidecarResult,
					),
				};
			} catch (error) {
				console.error("Failed to save exported video:", error);
				return {
					success: false,
					message: "Failed to save exported video",
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle(
		"write-exported-video-to-path",
		async (
			_event,
			videoData: ArrayBuffer,
			outputPath: string,
			captionSidecar?: CaptionSidecarPayload,
		) => {
			try {
				const sidecarPayload = parseCaptionSidecarPayload(captionSidecar);
				const sizeError = getInMemoryExportTooLargeMessage(videoData.byteLength);
				if (sizeError) {
					return {
						success: false,
						message: sizeError,
						canceled: false,
						error: sizeError,
					};
				}

				const resolvedPath = path.resolve(outputPath);
				await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
				await fs.writeFile(resolvedPath, Buffer.from(videoData));
				const captionSidecarResult = await writeCaptionSidecarsBestEffort(
					resolvedPath,
					sidecarPayload,
				);
				approveUserPath(resolvedPath);

				return {
					success: true,
					path: resolvedPath,
					message: withCaptionSidecarMessage(
						"Video exported successfully",
						captionSidecarResult,
					),
					canceled: false,
				};
			} catch (error) {
				console.error("Failed to write exported video to path:", error);
				return {
					success: false,
					message: "Failed to write exported video",
					canceled: false,
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle("get-export-working-directory", () => getExportWorkingDirectorySettings());
	ipcMain.handle("reset-export-working-directory", () => setExportWorkingFolder(null));
	ipcMain.handle("choose-export-working-directory", async (event) => {
		const owner = BrowserWindow.fromWebContents(event.sender);
		const options = {
			properties: ["openDirectory", "createDirectory"],
		} satisfies OpenDialogOptions;
		const selection = owner
			? await dialog.showOpenDialog(owner, options)
			: await dialog.showOpenDialog(options);
		if (selection.canceled || !selection.filePaths[0]) return null;
		return setExportWorkingFolder(selection.filePaths[0]);
	});
	ipcMain.handle("get-export-directory", async () => {
		try {
			const exportDir = await ensureExportDirectory(await getRecordingsDir());
			return { success: true, path: exportDir };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});

	/**
	 * Free space on the volume a capture or export is about to write to.
	 *
	 * Recording and exporting both fail only after the disk fills, which costs a
	 * take or a rendered export. The renderer asks first and refuses early instead.
	 */
	ipcMain.handle(
		"get-available-disk-space",
		async (_event, targetPath?: string, targetKind?: "export-temp" | "output-file") => {
			try {
				let directory: string;
				if (targetKind === "export-temp") {
					directory = await getExportWorkingDirectory();
				} else if (typeof targetPath === "string" && targetPath.length > 0) {
					directory =
						targetKind === "output-file" ? path.dirname(targetPath) : targetPath;
				} else {
					directory = await getRecordingsDir();
				}
				const stats = await fs.statfs(directory);
				return {
					success: true,
					path: directory,
					availableBytes: stats.bavail * stats.bsize,
				};
			} catch (error) {
				if (error instanceof ExportWorkingFolderUnavailable) {
					return {
						success: false,
						workingFolderUnavailable: true,
						path: error.directory,
						error: error.message,
					};
				}
				// An unsupported or unreadable volume must not stop the user: the write
				// itself still reports a real failure.
				return { success: false, error: String(error) };
			}
		},
	);

	// Resolving the native encoder runs `ffmpeg -encoders` plus probe encodes.
	// Warming it while the export menu is open keeps that cost off the export.
	ipcMain.handle(
		"warm-native-export",
		async (_event, options?: { encodingMode?: NativeExportEncodingMode }) => {
			try {
				await resolveNativeVideoEncoder(
					getFfmpegBinaryPath(),
					options?.encodingMode ?? "balanced",
				);
				return { success: true };
			} catch (error) {
				return { success: false, error: String(error) };
			}
		},
	);

	// Windows taskbar progress (-1 clears it, 2 would be indeterminate).
	ipcMain.handle("set-export-progress", (event, value: number) => {
		try {
			const target =
				BrowserWindow.fromWebContents(event.sender) ??
				BrowserWindow.getAllWindows()[0] ??
				null;
			if (!target) {
				return { success: false, error: "No window for export progress" };
			}
			const progress =
				typeof value === "number" && Number.isFinite(value)
					? Math.max(-1, Math.min(1, value))
					: -1;
			target.setProgressBar(progress);
			return { success: true };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});

	ipcMain.handle(
		"notify-export-complete",
		(_event, payload?: { title?: string; body?: string; filePath?: string }) => {
			try {
				if (!Notification.isSupported()) {
					return { success: false, error: "Notifications are unavailable" };
				}
				const notification = new Notification({
					title: payload?.title?.trim() || "Export complete",
					body: payload?.body?.trim() || "Your video is ready.",
				});
				const filePath = payload?.filePath;
				if (filePath) {
					notification.on("click", () => {
						try {
							shell.showItemInFolder(filePath);
						} catch {
							// The file may have been moved; nothing else to do.
						}
					});
				}
				notification.show();
				return { success: true };
			} catch (error) {
				return { success: false, error: String(error) };
			}
		},
	);

	// Used by the export-history list to hide files that were moved or deleted.
	// Answers only for paths the app is allowed to read, so it cannot be used to
	// probe the filesystem.
	ipcMain.handle("path-exists", async (_event, targetPath: string) => {
		try {
			if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
				return { exists: false };
			}
			if (!isAllowedLocalReadPath(path.resolve(targetPath))) {
				return { exists: false };
			}
			await fs.access(targetPath);
			return { exists: true };
		} catch {
			return { exists: false };
		}
	});

	ipcMain.handle(
		"finalize-exported-video",
		async (
			event,
			payload: {
				tempPath: string;
				fileName: string;
				outputPath?: string | null;
				saveDirectory?: string | null;
				captionSidecar?: CaptionSidecarPayload;
			},
		) => {
			const tempPath = payload?.tempPath;
			const fileName = payload?.fileName;
			if (typeof tempPath !== "string" || typeof fileName !== "string") {
				return { success: false, error: "Invalid finalize-exported-video payload" };
			}

			if (!(await findExportWorkingRoot(tempPath)) || !isOwnedExportPath(tempPath)) {
				return {
					success: false,
					error: "Temp path is not an app-managed export temp",
				};
			}

			try {
				await fs.access(tempPath);
			} catch {
				return {
					success: false,
					error: `Exported video temp file is missing: ${tempPath}`,
				};
			}

			try {
				const sidecarPayload = parseCaptionSidecarPayload(payload.captionSidecar);
				const completeSave = async (resolvedPath: string) => {
					const source = path.resolve(tempPath);
					const destination = path.resolve(resolvedPath);
					const samePath =
						process.platform === "win32"
							? source.toLowerCase() === destination.toLowerCase()
							: source === destination;
					if (samePath)
						throw new Error("Select a destination other than the export temp file");
					if (
						!(await moveOwnedExportPath(tempPath, () =>
							moveExportedTempFile(tempPath, resolvedPath),
						))
					) {
						throw new Error("Export temp is no longer available to save");
					}
					const captionSidecarResult = await writeCaptionSidecarsBestEffort(
						resolvedPath,
						sidecarPayload,
					);
					approveUserPath(resolvedPath);
					return {
						success: true,
						path: resolvedPath,
						canceled: false,
						message: withCaptionSidecarMessage(
							"Video exported successfully",
							captionSidecarResult,
						),
					};
				};

				if (payload.outputPath) {
					return await completeSave(path.resolve(payload.outputPath));
				}

				// Default destination: the app's visible exports folder, so the file
				// lands next to the recordings instead of a hidden temp folder.
				if (payload.saveDirectory) {
					const recordingsDir = await getRecordingsDir();
					const resolvedDirectory = path.resolve(payload.saveDirectory);
					if (!isPathInsideDirectory(resolvedDirectory, recordingsDir)) {
						return {
							success: false,
							error: "Export folder is outside the app library",
						};
					}
					await fs.mkdir(resolvedDirectory, { recursive: true });
					return await completeSave(
						await resolveAvailableExportPath(resolvedDirectory, fileName),
					);
				}

				const isGif = fileName.toLowerCase().endsWith(".gif");
				const filters = isGif
					? [{ name: "GIF Image", extensions: ["gif"] }]
					: [{ name: "MP4 Video", extensions: ["mp4"] }];
				const parentWindow = BrowserWindow.fromWebContents(event.sender);
				const saveDialogOptions: SaveDialogOptions = {
					title: isGif ? "Save Exported GIF" : "Save Exported Video",
					defaultPath: path.join(app.getPath("downloads"), fileName),
					filters,
					properties: ["createDirectory", "showOverwriteConfirmation"],
				};

				const result = parentWindow
					? await dialog.showSaveDialog(parentWindow, saveDialogOptions)
					: await dialog.showSaveDialog(saveDialogOptions);

				if (result.canceled || !result.filePath) {
					// Leave the temp file in place so the renderer can offer "Save Again"
					// without re-rendering. The renderer owns cleanup on discard.
					return {
						success: false,
						canceled: true,
						message: "Export canceled",
					};
				}

				return await completeSave(result.filePath);
			} catch (error) {
				console.error("Failed to finalize exported video:", error);
				return {
					success: false,
					canceled: false,
					message: "Failed to save exported video",
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle("discard-exported-temp", async (_event, tempPath: string) => {
		if (typeof tempPath !== "string" || tempPath.length === 0) {
			return { success: false, error: "Invalid temp path" };
		}
		if (!(await findExportWorkingRoot(tempPath)) || !isOwnedExportPath(tempPath)) {
			return {
				success: false,
				error: "Temp path is not an app-managed export temp",
			};
		}
		try {
			const discarded = await discardOwnedExportPath(tempPath);
			return discarded
				? { success: true }
				: { success: false, error: "Export temp is in use" };
		} catch (error) {
			return { success: false, error: String(error) };
		}
	});
}
