import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
	app,
	BrowserWindow,
	desktopCapturer,
	dialog,
	ipcMain,
	shell,
	systemPreferences,
} from "electron";
import { getHudCaptureExcludedProcessIds } from "../../../src/lib/hudCaptureProtection";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";
import { showCursor } from "../../cursorHider";
import { beginHudCaptureProtection, getHudOverlayCaptureProtectionEnabled } from "../../windows";
import { ALLOW_RECORDLY_WINDOW_CAPTURE } from "../constants";
import { startWindowBoundsCapture, stopWindowBoundsCapture } from "../cursor/bounds";
import { startInteractionCapture, stopInteractionCapture } from "../cursor/interaction";
import { resetKeycastCapture } from "../cursor/keycast";
import { startNativeCursorMonitor, stopNativeCursorMonitor } from "../cursor/monitor";
import {
	normalizeCursorTelemetrySamples,
	normalizeKeycastTelemetry,
	pauseCursorCaptureAtBoundary,
	persistPendingCursorTelemetry,
	resetCursorCaptureClock,
	resumeCursorCapture,
	sampleCursorPoint,
	snapshotCursorTelemetryForPersistence,
	startCursorSampling,
	stopCursorCapture,
	writeCursorTelemetry,
} from "../cursor/telemetry";
import { getFfmpegBinaryPath, getFfprobeBinaryPath } from "../ffmpeg/binary";
import { getMonitorHandles } from "../monitorResolver";
import {
	ensureNativeCaptureHelperBinary,
	ensureSwiftHelperBinary,
	getNativeCaptureHelperBinaryPath,
	getSystemCursorHelperBinaryPath,
	getSystemCursorHelperSourcePath,
	getWindowsCaptureExePath,
} from "../paths/binaries";
import { rememberApprovedLocalReadPath } from "../project/manager";
import {
	getBrowserMicSidecarFilters,
	shouldKeepRecordingAudioSidecars,
} from "../recording/audioFilters";
import {
	beginBrowserCapture,
	recoverBrowserCaptures,
	storeCompleteRecording,
} from "../recording/browserCapture";
import { reviewInterruptedCapture } from "../recording/browserRecoveryDialog";
import {
	getCompanionAudioFallbackInfo,
	getFileSizeIfPresent,
	type MicrophoneChunkTimingEvent,
	type MicrophonePauseInterval,
	type RecordingDiagnosticsSnapshot,
	recordNativeCaptureDiagnostics,
	summarizeMicrophoneChunkTiming,
	validateRecordedVideo,
	writeRecordingDiagnosticsSnapshot,
} from "../recording/diagnostics";
import {
	buildFfmpegCaptureArgs,
	waitForFfmpegCaptureStart,
	waitForFfmpegCaptureStop,
} from "../recording/ffmpeg";
import {
	attachNativeCaptureLifecycle,
	finalizeStoredVideo,
	muxNativeMacRecordingWithAudio,
	recoverNativeMacCaptureOutput,
	waitForNativeCaptureCommand,
	waitForNativeCaptureStart,
	waitForNativeCaptureStop,
} from "../recording/mac";
import { splitSavedRecording } from "../recording/splitSavedRecording";
import {
	attachWindowsCaptureLifecycle,
	isNativeWindowsCaptureAvailable,
	muxNativeWindowsVideoWithAudio,
	stopWindowsCaptureProcess,
	waitForWindowsCaptureStart,
} from "../recording/windows";
import {
	shouldStartWindowsBrowserMicrophoneFallback,
	shouldUseWindowsBrowserMicrophoneFallback,
} from "../recording/windowsFallbacks";
import {
	cachedSystemCursorAssets,
	cachedSystemCursorAssetsSourceMtimeMs,
	currentVideoPath,
	ffmpegCaptureOutputBuffer,
	ffmpegCaptureProcess,
	ffmpegCaptureTargetPath,
	ffmpegScreenRecordingActive,
	lastNativeCaptureDiagnostics,
	nativeCaptureMicrophonePath,
	nativeCaptureOutputBuffer,
	nativeCapturePaused,
	nativeCaptureProcess,
	nativeCaptureSystemAudioPath,
	nativeCaptureTargetPath,
	nativeScreenRecordingActive,
	selectedSource,
	setActiveCursorSamples,
	setCachedSystemCursorAssets,
	setCachedSystemCursorAssetsSourceMtimeMs,
	setCursorCaptureStartTimeMs,
	setFfmpegCaptureOutputBuffer,
	setFfmpegCaptureProcess,
	setFfmpegCaptureTargetPath,
	setFfmpegScreenRecordingActive,
	setIsCursorCaptureActive,
	setLastLeftClick,
	setLinuxCursorScreenPoint,
	setNativeCaptureMicrophonePath,
	setNativeCaptureOutputBuffer,
	setNativeCapturePaused,
	setNativeCaptureProcess,
	setNativeCaptureStopRequested,
	setNativeCaptureSystemAudioPath,
	setNativeCaptureTargetPath,
	setNativeScreenRecordingActive,
	setPendingCursorSamples,
	setWindowsCaptureOutputBuffer,
	setWindowsCapturePaused,
	setWindowsCaptureProcess,
	setWindowsCaptureStopRequested,
	setWindowsCaptureTargetPath,
	setWindowsCaptureTempVideoPath,
	setWindowsMicAudioPath,
	setWindowsNativeCaptureActive,
	setWindowsOrphanedMicAudioPath,
	setWindowsPendingVideoPath,
	setWindowsSystemAudioPath,
	windowsCaptureOutputBuffer,
	windowsCapturePaused,
	windowsCaptureProcess,
	windowsCaptureTargetPath,
	windowsCaptureTempVideoPath,
	windowsMicAudioPath,
	windowsNativeCaptureActive,
	windowsOrphanedMicAudioPath,
	windowsPendingVideoPath,
	windowsSystemAudioPath,
} from "../state";
import type { CursorTelemetryPoint, NativeMacRecordingOptions, SelectedSource } from "../types";
import {
	getMacPrivacySettingsUrl,
	getRecordingOutputDir,
	getRecordingsDir,
	getScreen,
	getTelemetryPathForVideo,
	moveFileWithOverwrite,
	normalizeVideoSourcePath,
	parseJsonWithByteOrderMark,
	parseWindowId,
} from "../utils";
import {
	resolveWindowsCaptureTarget,
	selectWindowsMonitorHandle,
} from "../windowsCaptureSelection";
import { bringSelectedWindowForward } from "./sources";

const execFileAsync = promisify(execFile);

async function writeWindowsRecordingDiagnostics(
	videoPath: string | null | undefined,
	snapshot: Omit<RecordingDiagnosticsSnapshot, "backend">,
) {
	if (!videoPath) {
		return null;
	}

	try {
		return await writeRecordingDiagnosticsSnapshot(videoPath, {
			backend: "windows-wgc",
			...snapshot,
		});
	} catch (error) {
		console.warn("Failed to write Windows recording diagnostics:", error);
		return null;
	}
}

// Diagnostics snapshots are appended through a serialized queue: it keeps the
// read-modify-write of the JSON log race-free, while the stop path can return as
// soon as the recording is validated instead of waiting on the several
// ffmpeg/ffprobe probes each snapshot performs (measured ~0.5-2 s on Windows).
let windowsDiagnosticsWriteQueue: Promise<unknown> = Promise.resolve();

function queueWindowsRecordingDiagnostics(
	videoPath: string | null | undefined,
	snapshot: Omit<RecordingDiagnosticsSnapshot, "backend">,
) {
	windowsDiagnosticsWriteQueue = windowsDiagnosticsWriteQueue
		.then(() => writeWindowsRecordingDiagnostics(videoPath, snapshot))
		.catch((error) => {
			console.warn("Failed to queue Windows recording diagnostics:", error);
			return null;
		});

	return windowsDiagnosticsWriteQueue;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function pickPrimitiveRecord(value: unknown) {
	if (!isRecord(value)) {
		return null;
	}

	const entries = Object.entries(value).filter(
		(entry): entry is [string, boolean | number | string] => {
			const primitive = entry[1];
			return (
				typeof primitive === "boolean" ||
				typeof primitive === "number" ||
				typeof primitive === "string"
			);
		},
	);

	return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function normalizeRendererTimestampMs(value: unknown) {
	const nowMs = Date.now();
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return nowMs;
	}

	return Math.min(Math.max(0, Math.round(value)), nowMs);
}

function pickMicrophoneChunkEvents(value: unknown): MicrophoneChunkTimingEvent[] | null {
	if (!Array.isArray(value)) {
		return null;
	}

	const events = value
		.map((event) => {
			if (!isRecord(event)) {
				return null;
			}

			const { index, size, elapsedMs, deltaMs, recordedElapsedMs, recordedDeltaMs } = event;
			if (
				typeof index !== "number" ||
				!Number.isFinite(index) ||
				index < 0 ||
				typeof size !== "number" ||
				!Number.isFinite(size) ||
				size < 0 ||
				typeof elapsedMs !== "number" ||
				!Number.isFinite(elapsedMs) ||
				elapsedMs < 0
			) {
				return null;
			}

			return {
				index: Math.round(index),
				size: Math.round(size),
				elapsedMs: Math.round(elapsedMs),
				deltaMs:
					typeof deltaMs === "number" && Number.isFinite(deltaMs)
						? Math.max(0, Math.round(deltaMs))
						: null,
				...(typeof recordedElapsedMs === "number" &&
				Number.isFinite(recordedElapsedMs) &&
				recordedElapsedMs >= 0
					? { recordedElapsedMs: Math.round(recordedElapsedMs) }
					: {}),
				recordedDeltaMs:
					typeof recordedDeltaMs === "number" && Number.isFinite(recordedDeltaMs)
						? Math.max(0, Math.round(recordedDeltaMs))
						: null,
			};
		})
		.filter((event): event is NonNullable<typeof event> => event !== null);

	return events.length > 0 ? events : null;
}

function pickMicrophonePauseIntervals(value: unknown): MicrophonePauseInterval[] | null {
	if (!Array.isArray(value)) {
		return null;
	}

	const intervals = value
		.map((interval) => {
			if (
				!isRecord(interval) ||
				typeof interval.startElapsedMs !== "number" ||
				!Number.isFinite(interval.startElapsedMs) ||
				interval.startElapsedMs < 0
			) {
				return null;
			}

			const startElapsedMs = Math.max(0, Math.round(interval.startElapsedMs));
			return {
				startElapsedMs,
				...(typeof interval.endElapsedMs === "number" &&
				Number.isFinite(interval.endElapsedMs) &&
				interval.endElapsedMs >= startElapsedMs
					? { endElapsedMs: Math.round(interval.endElapsedMs) }
					: {}),
				...(typeof interval.durationMs === "number" &&
				Number.isFinite(interval.durationMs) &&
				interval.durationMs >= 0
					? { durationMs: Math.round(interval.durationMs) }
					: {}),
			};
		})
		.filter((interval): interval is NonNullable<typeof interval> => interval !== null);

	return intervals.length > 0 ? intervals : null;
}

function pickAudioInputDevices(value: unknown) {
	if (!Array.isArray(value)) {
		return null;
	}

	const devices = value
		.map((device) => {
			if (!isRecord(device) || typeof device.deviceId !== "string") {
				return null;
			}

			return {
				deviceId: device.deviceId,
				...(typeof device.groupId === "string" ? { groupId: device.groupId } : {}),
				label: typeof device.label === "string" ? device.label : "",
			};
		})
		.filter((device): device is NonNullable<typeof device> => device !== null);

	return devices.length > 0 ? devices : null;
}

async function getSystemCursorAssets() {
	if (process.platform !== "darwin") {
		setCachedSystemCursorAssets({});
		setCachedSystemCursorAssetsSourceMtimeMs(null);
		return cachedSystemCursorAssets ?? {};
	}
	const sourcePath = getSystemCursorHelperSourcePath();
	const sourceStat = await fs.stat(sourcePath);
	if (cachedSystemCursorAssets && cachedSystemCursorAssetsSourceMtimeMs === sourceStat.mtimeMs) {
		return cachedSystemCursorAssets;
	}
	const binaryPath = await ensureSwiftHelperBinary(
		sourcePath,
		getSystemCursorHelperBinaryPath(),
		"system cursor helper",
		"recordly-system-cursors",
	);
	const { stdout } = await execFileAsync(binaryPath, [], {
		...HIDDEN_WINDOW_OPTIONS,
		timeout: 15000,
		maxBuffer: 20 * 1024 * 1024,
	});
	const parsed = JSON.parse(stdout) as Record<
		string,
		Partial<import("../types").SystemCursorAsset>
	>;
	const result = Object.fromEntries(
		Object.entries(parsed).filter(
			([, asset]) =>
				typeof asset?.dataUrl === "string" &&
				typeof asset?.hotspotX === "number" &&
				typeof asset?.hotspotY === "number" &&
				typeof asset?.width === "number" &&
				typeof asset?.height === "number",
		),
	) as Record<string, import("../types").SystemCursorAsset>;
	setCachedSystemCursorAssets(result);
	setCachedSystemCursorAssetsSourceMtimeMs(sourceStat.mtimeMs);
	return result;
}

function normalizeDesktopSourceName(value: string) {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

async function cleanupWindowsOrphanedMicAudioPath(filePath: string | null) {
	if (!filePath) {
		return;
	}

	if (shouldKeepRecordingAudioSidecars()) {
		console.log(`[recording] Keeping orphaned native mic sidecar for diagnostics: ${filePath}`);
		return;
	}

	await fs.rm(filePath, { force: true }).catch(() => undefined);
}

async function pathExists(filePath: string | null | undefined) {
	if (!filePath) {
		return false;
	}

	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function resolveExistingPath(...candidates: Array<string | null | undefined>) {
	for (const candidate of candidates) {
		if (await pathExists(candidate)) {
			return candidate ?? null;
		}
	}

	return null;
}

type NativeWindowsStopResult = {
	success: boolean;
	path?: string;
	message?: string;
	error?: string;
	code?: string;
	partialOutputPath?: string;
};

// Guards the Windows stop path so a double stop/cancel cannot run the finish
// sequence twice at the same time (or hang waiting on a second helper exit).
let windowsStopInFlight: Promise<NativeWindowsStopResult> | null = null;

function stopWindowsNativeScreenRecording(): Promise<NativeWindowsStopResult> {
	if (!windowsStopInFlight) {
		windowsStopInFlight = runWindowsNativeScreenRecordingStop().finally(() => {
			windowsStopInFlight = null;
		});
	}

	return windowsStopInFlight;
}

/**
 * Moves a companion audio sidecar written next to the helper's temp video into
 * the recordings directory. Missing sidecars are normal (no audio requested),
 * so every failure is non-fatal.
 */
async function moveTempWindowsAudioCompanion(
	tempVideoPath: string,
	suffix: string,
	finalPath: string | null,
) {
	if (!finalPath) {
		return null;
	}

	const tempAudioPath = tempVideoPath.replace(/\.[^.]+$/u, suffix);
	if (!(await pathExists(tempAudioPath))) {
		return null;
	}

	try {
		await moveFileWithOverwrite(tempAudioPath, finalPath);
		const tempJson = `${tempAudioPath}.json`;
		if (await pathExists(tempJson)) {
			await moveFileWithOverwrite(tempJson, `${finalPath}.json`);
		}
		return finalPath;
	} catch (error) {
		console.warn(`[recording] Failed to move Windows audio sidecar ${tempAudioPath}:`, error);
		return null;
	}
}

/**
 * Windows native capture stop.
 *
 * The helper's stop path can take as long as the recording lasted (see the
 * note on `WINDOWS_CAPTURE_STOP_GRACE_MS` in ../recording/windows.ts), so the
 * wait is bounded and the helper is terminated when it overruns. The recording
 * is then recovered from the bytes already on disk instead of aborting the
 * finish path, which is what used to leave the user without an editor.
 */
async function runWindowsNativeScreenRecordingStop(): Promise<NativeWindowsStopResult> {
	const proc = windowsCaptureProcess;
	const preferredVideoPath = windowsCaptureTargetPath;
	const tempVideoPath = windowsCaptureTempVideoPath;
	const preferredOrphanedMicAudioPath = windowsOrphanedMicAudioPath;
	const diagnosticsSystemAudioPath = windowsSystemAudioPath;
	const diagnosticsMicAudioPath = windowsMicAudioPath;

	if (!proc && !windowsNativeCaptureActive) {
		// Idempotent second stop: hand back the recording a previous stop already
		// finalized when it still exists.
		const finishedPath = await resolveExistingPath(
			windowsPendingVideoPath,
			windowsCaptureTargetPath,
		);
		if (finishedPath) {
			return { success: true, path: finishedPath };
		}

		return { success: false, message: "No native Windows screen recording is active." };
	}

	try {
		if (!proc) {
			throw new Error("Native Windows capture process is not running");
		}

		setWindowsCaptureStopRequested(true);
		const outcome = await stopWindowsCaptureProcess(proc);

		// Candidate outputs in priority order: what the helper reported, the temp
		// file it was spawned with, and the final destination. A forced stop
		// leaves the MP4 without its `moov` atom, so each candidate is validated
		// before it is used — a truncated file must never reach the editor.
		const candidates = [outcome.outputPath, tempVideoPath, preferredVideoPath].filter(
			(candidate): candidate is string => Boolean(candidate),
		);

		let recovered: { path: string; fileSizeBytes: number; durationSeconds: number } | null =
			null;
		for (const candidate of new Set(candidates)) {
			if (!(await pathExists(candidate))) {
				continue;
			}

			try {
				const validation = await validateRecordedVideo(candidate);
				recovered = { path: candidate, ...validation };
				break;
			} catch (error) {
				console.warn(
					`[recording] Windows capture output is not playable, trying the next candidate: ${candidate}`,
					error,
				);
			}
		}

		if (!recovered) {
			throw new Error(
				outcome.error ??
					"No playable native Windows capture output was found after stopping the helper",
			);
		}

		let finalVideoPath = recovered.path;
		if (
			tempVideoPath &&
			recovered.path === tempVideoPath &&
			preferredVideoPath &&
			preferredVideoPath !== tempVideoPath
		) {
			try {
				await moveFileWithOverwrite(tempVideoPath, preferredVideoPath);
				finalVideoPath = preferredVideoPath;
			} catch (error) {
				// Keep using the temp file: a playable recording matters more than
				// its final location.
				console.warn("[recording] Failed to move Windows capture into place:", error);
			}
		}

		if (tempVideoPath) {
			await moveTempWindowsAudioCompanion(
				tempVideoPath,
				".system.wav",
				windowsSystemAudioPath,
			);
			await moveTempWindowsAudioCompanion(tempVideoPath, ".mic.wav", windowsMicAudioPath);
		}

		setWindowsCaptureProcess(null);
		setWindowsNativeCaptureActive(false);
		setNativeScreenRecordingActive(false);
		setWindowsCaptureTargetPath(null);
		setWindowsCaptureTempVideoPath(null);
		setWindowsCaptureStopRequested(false);
		setWindowsCapturePaused(false);
		setWindowsOrphanedMicAudioPath(null);
		await cleanupWindowsOrphanedMicAudioPath(preferredOrphanedMicAudioPath);
		setWindowsPendingVideoPath(finalVideoPath);
		recordNativeCaptureDiagnostics({
			backend: "windows-wgc",
			phase: "stop",
			outputPath: finalVideoPath,
			systemAudioPath: diagnosticsSystemAudioPath,
			microphonePath: diagnosticsMicAudioPath,
			processOutput: windowsCaptureOutputBuffer.trim() || undefined,
			fileSizeBytes: recovered.fileSizeBytes,
			error: outcome.timedOut
				? `Native Windows capture was force-stopped after ${outcome.forced ? "its stop budget expired" : "an error"}`
				: undefined,
		});
		// Fire-and-forget: the snapshot probes the file with ffmpeg/ffprobe and
		// must not delay the editor opening.
		void queueWindowsRecordingDiagnostics(finalVideoPath, {
			phase: "stop",
			outputPath: finalVideoPath,
			systemAudioPath: diagnosticsSystemAudioPath,
			microphonePath: diagnosticsMicAudioPath,
			processOutput: windowsCaptureOutputBuffer.trim() || undefined,
			details: {
				fileSizeBytes: recovered.fileSizeBytes,
				durationSeconds: recovered.durationSeconds,
				forcedStop: outcome.forced || undefined,
				recoveredTempOutput: finalVideoPath !== preferredVideoPath || undefined,
			},
		});

		// Persist cursor telemetry before returning so the editor can find it immediately
		snapshotCursorTelemetryForPersistence();
		try {
			await persistPendingCursorTelemetry(finalVideoPath);
		} catch (error) {
			console.warn("Failed to persist cursor telemetry during native stop:", error);
		}

		return { success: true, path: finalVideoPath };
	} catch (error) {
		console.error("Failed to stop native Windows capture:", error);
		const recoveredSystemAudioPath = await resolveExistingPath(windowsSystemAudioPath);
		const recoveredMicAudioPath = await resolveExistingPath(windowsMicAudioPath);
		const fallbackOrphanedMicAudioPath = windowsOrphanedMicAudioPath;
		const fallbackPath = await resolveExistingPath(
			windowsPendingVideoPath,
			windowsCaptureTargetPath,
			tempVideoPath,
		);

		setWindowsNativeCaptureActive(false);
		setNativeScreenRecordingActive(false);
		setWindowsCaptureProcess(null);
		setWindowsCaptureTargetPath(null);
		setWindowsCaptureTempVideoPath(null);
		setWindowsCaptureStopRequested(false);
		setWindowsCapturePaused(false);
		setWindowsOrphanedMicAudioPath(null);
		setWindowsSystemAudioPath(null);
		setWindowsMicAudioPath(null);
		setWindowsPendingVideoPath(null);
		await cleanupWindowsOrphanedMicAudioPath(fallbackOrphanedMicAudioPath);

		recordNativeCaptureDiagnostics({
			backend: "windows-wgc",
			phase: "stop",
			outputPath: fallbackPath,
			systemAudioPath: recoveredSystemAudioPath ?? diagnosticsSystemAudioPath,
			microphonePath: recoveredMicAudioPath ?? diagnosticsMicAudioPath,
			processOutput: windowsCaptureOutputBuffer.trim() || undefined,
			fileSizeBytes: await getFileSizeIfPresent(fallbackPath),
			error: String(error),
		});
		await writeWindowsRecordingDiagnostics(fallbackPath, {
			phase: "stop",
			outputPath: fallbackPath,
			systemAudioPath: recoveredSystemAudioPath ?? diagnosticsSystemAudioPath,
			microphonePath: recoveredMicAudioPath ?? diagnosticsMicAudioPath,
			processOutput: windowsCaptureOutputBuffer.trim() || undefined,
			error: String(error),
			details: {
				fileSizeBytes: await getFileSizeIfPresent(fallbackPath),
				recoveredAfterStopFailure: false,
			},
		});

		return {
			success: false,
			message: "Failed to stop native Windows capture",
			error: String(error),
			// The partial file is intentionally kept on disk: it is the only copy of
			// the take and is useful for diagnostics/salvage tooling.
			partialOutputPath: fallbackPath ?? tempVideoPath ?? undefined,
			code: "NATIVE_WINDOWS_OUTPUT_UNRECOVERABLE",
		};
	}
}

export function registerRecordingHandlers(
	onRecordingStateChange?: (recording: boolean, sourceName: string) => void,
) {
	let splitting = false;
	ipcMain.handle("split-saved-recording", async (_, file: string, minutes: number) => {
		if (
			splitting ||
			!currentVideoPath ||
			file !== currentVideoPath ||
			!Number.isInteger(minutes) ||
			minutes < 1 ||
			minutes > 480
		)
			return { success: false };
		splitting = true;
		try {
			const result = await splitSavedRecording(
				file,
				await getRecordingOutputDir(),
				await getRecordingsDir(),
				minutes * 60,
				{ ffmpeg: getFfmpegBinaryPath(), ffprobe: getFfprobeBinaryPath() },
			);
			return { success: true, count: result?.count ?? 0 };
		} catch (error) {
			console.warn("Original recording preserved after segmentation error", error);
			return { success: false };
		} finally {
			splitting = false;
		}
	});
	ipcMain.handle(
		"start-native-screen-recording",
		async (_, source: SelectedSource, options?: NativeMacRecordingOptions) => {
			// Protect the HUD at the capture boundary, before the renderer publishes recording state.
			beginHudCaptureProtection();
			const visibleWindowBounds = source.id?.startsWith("window:")
				? await bringSelectedWindowForward(source)
				: null;

			// Windows native capture path
			if (process.platform === "win32") {
				const windowsCaptureAvailable = await isNativeWindowsCaptureAvailable();
				if (!windowsCaptureAvailable) {
					return {
						success: false,
						message: "Native Windows capture is not available on this system.",
					};
				}

				if (windowsCaptureProcess && !windowsNativeCaptureActive) {
					try {
						windowsCaptureProcess.kill();
					} catch {
						/* ignore */
					}
					setWindowsCaptureProcess(null);
					setWindowsCaptureTargetPath(null);
					setWindowsCaptureStopRequested(false);
				}

				if (windowsCaptureProcess) {
					return {
						success: false,
						message: "A native Windows screen recording is already active.",
					};
				}

				let wcProc: ChildProcessWithoutNullStreams | null = null;
				let tempVideoPath: string | null = null;
				let tempSystemAudioPath: string | null = null;
				let tempMicPath: string | null = null;
				try {
					const exePath = getWindowsCaptureExePath();
					// New footage goes to the cache folder so the recordings root stays
					// the place where the user's finished, exported videos appear.
					const recordingsDir = await getRecordingOutputDir();
					const timestamp = Date.now();
					const outputPath = path.join(recordingsDir, `recording-${timestamp}.mp4`);
					tempVideoPath = path.join(
						app.getPath("temp"),
						`recordly-native-${timestamp}.mp4`,
					);

					let captureOutput = "";
					let systemAudioPath: string | null = null;
					let microphonePath: string | null = null;
					let orphanedMicAudioPath: string | null = null;

					const browserMicFallbackRequested =
						shouldStartWindowsBrowserMicrophoneFallback(options);
					const captureTarget = resolveWindowsCaptureTarget(
						source,
						getScreen().getAllDisplays(),
						getScreen().getPrimaryDisplay(),
					);
					const displayBounds =
						captureTarget.kind === "display" ? captureTarget.bounds : null;
					// Which strategy matched the chosen screen to a monitor handle; kept
					// for diagnostics so a wrong-screen recording is visible after the fact.
					let monitorMatchStrategy: string | null = null;
					let physicalDisplayBounds: {
						x: number;
						y: number;
						width: number;
						height: number;
					} | null = null;
					/** Region the capture was cropped to, when the user drew one. */
					let cropBounds: { x: number; y: number; width: number; height: number } | null =
						null;
					/** Whether the requested display id was resolved again, for diagnostics. */
					let displayIdMatched: boolean | null = null;
					setWindowsOrphanedMicAudioPath(null);

					const config: Record<string, unknown> = {
						outputPath: tempVideoPath,
						fps: 60,
					};

					if (captureTarget.kind === "invalid-window") {
						return {
							success: false,
							message:
								"Selected window is no longer available. Please choose the window again.",
						};
					}

					if (captureTarget.kind === "window") {
						config.windowHandle = captureTarget.windowHandle;
					} else {
						// Windows Graphics Capture (WGC) needs a raw HMONITOR handle, and the
						// helper works in physical pixels while Electron reports DIP. The
						// resolver validates every strategy it tries; when it cannot decide,
						// the Electron id and DIP bounds are forwarded as before and the
						// helper still attempts its own coordinate match.
						const monitorSelection = selectWindowsMonitorHandle(
							{ id: captureTarget.displayId, bounds: captureTarget.bounds },
							getScreen().getAllDisplays(),
							getMonitorHandles(),
						);

						if (monitorSelection) {
							config.displayId = monitorSelection.handle;
							config.displayX = monitorSelection.bounds.x;
							config.displayY = monitorSelection.bounds.y;
							config.displayW = monitorSelection.bounds.width;
							config.displayH = monitorSelection.bounds.height;
							physicalDisplayBounds = monitorSelection.bounds;
						} else {
							config.displayId = captureTarget.displayId;
							config.displayX = Math.round(captureTarget.bounds.x);
							config.displayY = Math.round(captureTarget.bounds.y);
							config.displayW = Math.round(captureTarget.bounds.width);
							config.displayH = Math.round(captureTarget.bounds.height);
						}

						// Whether the id the renderer sent could be resolved again at all:
						// when it could not, the bounds belong to the primary display and the
						// diagnostics must not read as if the user's choice was honoured.
						displayIdMatched = captureTarget.matchedRequestedDisplay ?? null;
						monitorMatchStrategy = monitorSelection?.strategy ?? null;

						// A region the user drew crops the monitor capture, so only that
						// part is recorded no matter which window is in front afterwards.
						// It is optional: without one the whole monitor is captured.
						const requestedRegion = options?.captureRegion;
						if (
							requestedRegion &&
							Number.isFinite(requestedRegion.x) &&
							Number.isFinite(requestedRegion.y) &&
							requestedRegion.width > 1 &&
							requestedRegion.height > 1
						) {
							const cropX = Math.round(requestedRegion.x);
							const cropY = Math.round(requestedRegion.y);
							const cropW = Math.round(requestedRegion.width);
							const cropH = Math.round(requestedRegion.height);
							config.cropX = cropX;
							config.cropY = cropY;
							config.cropW = cropW;
							config.cropH = cropH;
							cropBounds = { x: cropX, y: cropY, width: cropW, height: cropH };
						}
					}

					if (options?.capturesSystemAudio) {
						systemAudioPath = path.join(
							recordingsDir,
							`recording-${timestamp}.system.wav`,
						);
						tempSystemAudioPath = path.join(
							app.getPath("temp"),
							`recordly-native-${timestamp}.system.wav`,
						);
						config.captureSystemAudio = true;
						config.audioOutputPath = tempSystemAudioPath;
						setWindowsSystemAudioPath(systemAudioPath);
					} else {
						setWindowsSystemAudioPath(null);
					}

					if (options?.capturesMicrophone && !browserMicFallbackRequested) {
						microphonePath = path.join(recordingsDir, `recording-${timestamp}.mic.wav`);
						tempMicPath = path.join(
							app.getPath("temp"),
							`recordly-native-${timestamp}.mic.wav`,
						);
						config.captureMic = true;
						config.micOutputPath = tempMicPath;
						if (options.microphoneDeviceId) {
							config.micDeviceId = options.microphoneDeviceId;
						}
						if (options.microphoneLabel) {
							config.micDeviceName = options.microphoneLabel;
						}
						setWindowsMicAudioPath(microphonePath);
					} else if (browserMicFallbackRequested) {
						config.captureMic = false;
						setWindowsMicAudioPath(null);
					} else {
						setWindowsMicAudioPath(null);
					}

					recordNativeCaptureDiagnostics({
						backend: "windows-wgc",
						phase: "start",
						sourceId: source?.id ?? null,
						sourceType: source?.sourceType ?? "unknown",
						displayId: typeof config.displayId === "number" ? config.displayId : null,
						displayBounds,
						physicalBounds: physicalDisplayBounds,
						cropBounds,
						displayIdMatched,
						monitorMatchStrategy,
						windowHandle:
							typeof config.windowHandle === "number" ? config.windowHandle : null,
						helperPath: exePath,
						outputPath,
						systemAudioPath,
						microphonePath,
					});

					setWindowsCaptureOutputBuffer("");
					setWindowsCaptureTargetPath(outputPath);
					setWindowsCaptureTempVideoPath(tempVideoPath);
					setWindowsCaptureStopRequested(false);
					setWindowsCapturePaused(false);

					wcProc = spawn(exePath, [JSON.stringify(config)], {
						...HIDDEN_WINDOW_OPTIONS,
						cwd: recordingsDir,
						stdio: ["pipe", "pipe", "pipe"],
						env: process.env,
					});
					setWindowsCaptureProcess(wcProc);
					attachWindowsCaptureLifecycle(wcProc);

					wcProc.stdout.on("data", (chunk: Buffer) => {
						const msg = chunk.toString();
						captureOutput += msg;
						setWindowsCaptureOutputBuffer(captureOutput);
					});
					wcProc.stderr.on("data", (chunk: Buffer) => {
						const msg = chunk.toString();
						captureOutput += msg;
						setWindowsCaptureOutputBuffer(captureOutput);
					});

					await waitForWindowsCaptureStart(wcProc);
					const microphoneFallbackRequired =
						browserMicFallbackRequested ||
						shouldUseWindowsBrowserMicrophoneFallback(captureOutput, options);
					if (microphoneFallbackRequired) {
						orphanedMicAudioPath = tempMicPath ?? microphonePath;
						setWindowsOrphanedMicAudioPath(orphanedMicAudioPath);
						microphonePath = null;
						setWindowsMicAudioPath(null);
					}
					setWindowsNativeCaptureActive(true);
					setNativeScreenRecordingActive(true);
					recordNativeCaptureDiagnostics({
						backend: "windows-wgc",
						phase: "start",
						sourceId: source?.id ?? null,
						sourceType: source?.sourceType ?? "unknown",
						displayId: typeof config.displayId === "number" ? config.displayId : null,
						displayBounds,
						windowHandle:
							typeof config.windowHandle === "number" ? config.windowHandle : null,
						helperPath: exePath,
						outputPath,
						systemAudioPath,
						microphonePath,
						processOutput: captureOutput.trim() || undefined,
					});
					return { success: true, microphoneFallbackRequired };
				} catch (error) {
					recordNativeCaptureDiagnostics({
						backend: "windows-wgc",
						phase: "start",
						sourceId: source?.id ?? null,
						sourceType: source?.sourceType ?? "unknown",
						helperPath: windowsCaptureTargetPath ? getWindowsCaptureExePath() : null,
						outputPath: windowsCaptureTargetPath,
						systemAudioPath: windowsSystemAudioPath,
						microphonePath: windowsMicAudioPath,
						processOutput: windowsCaptureOutputBuffer.trim() || undefined,
						error: String(error),
					});
					console.error("Failed to start native Windows capture:", error);
					try {
						if (wcProc) wcProc.kill();
					} catch {
						/* ignore */
					}
					await Promise.allSettled([
						tempVideoPath
							? fs.rm(tempVideoPath, { force: true }).catch(() => undefined)
							: Promise.resolve(),
						tempSystemAudioPath
							? fs.rm(tempSystemAudioPath, { force: true }).catch(() => undefined)
							: Promise.resolve(),
						tempMicPath
							? fs.rm(tempMicPath, { force: true }).catch(() => undefined)
							: Promise.resolve(),
					]);
					setWindowsNativeCaptureActive(false);
					setNativeScreenRecordingActive(false);
					setWindowsCaptureProcess(null);
					setWindowsCaptureTargetPath(null);
					setWindowsCaptureTempVideoPath(null);
					setWindowsSystemAudioPath(null);
					setWindowsMicAudioPath(null);
					setWindowsOrphanedMicAudioPath(null);
					setWindowsCaptureStopRequested(false);
					setWindowsCapturePaused(false);
					return {
						success: false,
						message: "Failed to start native Windows capture",
						error: String(error),
					};
				}
			}

			if (process.platform !== "darwin") {
				return {
					success: false,
					message: "Native screen recording is only available on macOS.",
				};
			}

			if (nativeCaptureProcess && !nativeScreenRecordingActive) {
				try {
					nativeCaptureProcess.kill();
				} catch {
					// ignore stale helper cleanup failures
				}
				setNativeCaptureProcess(null);
				setNativeCaptureTargetPath(null);
				setNativeCaptureStopRequested(false);
			}

			if (nativeCaptureProcess) {
				return { success: false, message: "A native screen recording is already active." };
			}

			let captProc: ChildProcessWithoutNullStreams | null = null;
			try {
				const recordingsDir = await getRecordingOutputDir();

				// Warm up TCC: trigger an Electron-level screen capture API call so macOS
				// activates the screen-recording grant for this process tree before the
				// native helper binary spawns and calls SCStream.startCapture().
				try {
					await desktopCapturer.getSources({
						types: ["screen"],
						thumbnailSize: { width: 1, height: 1 },
					});
				} catch {
					// non-fatal – the helper will report its own TCC status
				}

				// Ensure microphone TCC is granted for this process tree when mic capture
				// is requested, so the child helper inherits the grant.
				if (options?.capturesMicrophone) {
					const micStatus = systemPreferences.getMediaAccessStatus("microphone");
					if (micStatus !== "granted") {
						await systemPreferences.askForMediaAccess("microphone");
					}
				}

				const appName = normalizeDesktopSourceName(String(source?.appName ?? ""));
				const ownAppName = normalizeDesktopSourceName(app.getName());
				if (
					!ALLOW_RECORDLY_WINDOW_CAPTURE &&
					source?.id?.startsWith("window:") &&
					appName &&
					(appName === ownAppName || appName === "recordly")
				) {
					return {
						success: false,
						message:
							"Cannot record Recordly windows. Please select another app window.",
					};
				}

				const helperPath = await ensureNativeCaptureHelperBinary();
				const timestamp = Date.now();
				const outputPath = path.join(recordingsDir, `recording-${timestamp}.mp4`);
				const capturesSystemAudio = Boolean(options?.capturesSystemAudio);
				const capturesMicrophone = Boolean(options?.capturesMicrophone);
				const systemAudioOutputPath = capturesSystemAudio
					? path.join(recordingsDir, `recording-${timestamp}.system.m4a`)
					: null;
				const microphoneOutputPath = capturesMicrophone
					? path.join(recordingsDir, `recording-${timestamp}.mic.m4a`)
					: null;
				const config: Record<string, unknown> = {
					fps: 60,
					outputPath,
					capturesSystemAudio,
					capturesMicrophone,
				};

				const excludedProcessIds = getHudCaptureExcludedProcessIds(
					process.platform,
					getHudOverlayCaptureProtectionEnabled(),
					process.pid,
				);
				if (excludedProcessIds.length > 0) {
					config.excludedProcessIds = excludedProcessIds;
				}

				if (options?.microphoneDeviceId) {
					config.microphoneDeviceId = options.microphoneDeviceId;
				}

				if (options?.microphoneLabel) {
					config.microphoneLabel = options.microphoneLabel;
				}

				if (systemAudioOutputPath) {
					config.systemAudioOutputPath = systemAudioOutputPath;
				}

				if (microphoneOutputPath) {
					config.microphoneOutputPath = microphoneOutputPath;
				}

				const windowId = parseWindowId(source?.id);
				const screenId = Number(source?.display_id);
				const capturesWindow = Boolean(
					Number.isFinite(windowId) && windowId && source?.id?.startsWith("window:"),
				);

				if (capturesWindow) {
					config.windowId = windowId;
					if (visibleWindowBounds) {
						config.windowX = visibleWindowBounds.x;
						config.windowY = visibleWindowBounds.y;
						config.windowWidth = visibleWindowBounds.width;
						config.windowHeight = visibleWindowBounds.height;
					}
				} else if (Number.isFinite(screenId) && screenId > 0) {
					config.displayId = screenId;
				} else {
					config.displayId = Number(getScreen().getPrimaryDisplay().id);
				}

				// A region the user drew crops the display capture, exactly as it does
				// on Windows: the rectangle arrives in physical pixels relative to that
				// display, and the recorder cuts every frame to it. Without one the whole
				// display is recorded. A tracked window keeps its own crop, because the
				// region is only offered for a monitor source.
				const requestedRegion = options?.captureRegion;
				if (
					!capturesWindow &&
					requestedRegion &&
					Number.isFinite(requestedRegion.x) &&
					Number.isFinite(requestedRegion.y) &&
					requestedRegion.width > 1 &&
					requestedRegion.height > 1
				) {
					config.regionX = Math.round(requestedRegion.x);
					config.regionY = Math.round(requestedRegion.y);
					config.regionWidth = Math.round(requestedRegion.width);
					config.regionHeight = Math.round(requestedRegion.height);
				}

				setNativeCaptureOutputBuffer("");
				setNativeCaptureTargetPath(outputPath);
				setNativeCaptureSystemAudioPath(systemAudioOutputPath);
				setNativeCaptureMicrophonePath(microphoneOutputPath);
				setNativeCaptureStopRequested(false);
				setNativeCapturePaused(false);
				captProc = spawn(helperPath, [JSON.stringify(config)], {
					...HIDDEN_WINDOW_OPTIONS,
					cwd: recordingsDir,
					stdio: ["pipe", "pipe", "pipe"],
				});
				setNativeCaptureProcess(captProc);
				attachNativeCaptureLifecycle(captProc);

				captProc.stdout.on("data", (chunk: Buffer) => {
					if (nativeCaptureProcess !== captProc) return;
					setNativeCaptureOutputBuffer(nativeCaptureOutputBuffer + chunk.toString());
				});
				captProc.stderr.on("data", (chunk: Buffer) => {
					if (nativeCaptureProcess !== captProc) return;
					setNativeCaptureOutputBuffer(nativeCaptureOutputBuffer + chunk.toString());
				});

				await waitForNativeCaptureStart(captProc);
				setNativeScreenRecordingActive(true);

				// If the native helper reported MICROPHONE_CAPTURE_UNAVAILABLE, it started
				// capture without microphone.  Clear the mic path so the renderer can fall
				// back to a browser-side sidecar recording for the microphone track.
				const micUnavailableNatively = nativeCaptureOutputBuffer.includes(
					"MICROPHONE_CAPTURE_UNAVAILABLE",
				);
				if (micUnavailableNatively) {
					setNativeCaptureMicrophonePath(null);
				}

				recordNativeCaptureDiagnostics({
					backend: "mac-screencapturekit",
					phase: "start",
					sourceId: source?.id ?? null,
					sourceType: source?.sourceType ?? "unknown",
					displayId: typeof config.displayId === "number" ? config.displayId : null,
					helperPath,
					outputPath,
					systemAudioPath: systemAudioOutputPath,
					microphonePath: nativeCaptureMicrophonePath,
					processOutput: nativeCaptureOutputBuffer.trim() || undefined,
				});
				return {
					success: true,
					microphoneFallbackRequired: micUnavailableNatively,
				};
			} catch (error) {
				console.error("Failed to start native ScreenCaptureKit recording:", error);
				const errorStr = String(error);

				// Detect TCC (screen recording permission) errors and show a helpful dialog
				if (
					errorStr.includes("declined TCC") ||
					errorStr.includes("declined TCCs") ||
					errorStr.includes("SCREEN_RECORDING_PERMISSION_DENIED")
				) {
					const { response } = await dialog.showMessageBox({
						type: "warning",
						title: "Screen Recording Permission Required",
						message:
							"Recordly needs screen recording permission to capture your screen.",
						detail: "Please open System Settings > Privacy & Security > Screen Recording, make sure Recordly is toggled ON, then try recording again.",
						buttons: ["Open System Settings", "Cancel"],
						defaultId: 0,
						cancelId: 1,
					});
					if (response === 0) {
						await shell.openExternal(getMacPrivacySettingsUrl("screen"));
					}
					try {
						if (captProc) captProc.kill();
					} catch {
						/* ignore */
					}
					setNativeScreenRecordingActive(false);
					setNativeCaptureProcess(null);
					setNativeCaptureTargetPath(null);
					setNativeCaptureSystemAudioPath(null);
					setNativeCaptureMicrophonePath(null);
					setNativeCaptureStopRequested(false);
					setNativeCapturePaused(false);
					return {
						success: false,
						message:
							"Screen recording permission not granted. Please allow access in System Settings and restart the app.",
						userNotified: true,
					};
				}

				if (errorStr.includes("MICROPHONE_PERMISSION_DENIED")) {
					const { response } = await dialog.showMessageBox({
						type: "warning",
						title: "Microphone Permission Required",
						message: "Recordly needs microphone permission to record audio.",
						detail: "Please open System Settings > Privacy & Security > Microphone, make sure Recordly is toggled ON, then try recording again.",
						buttons: ["Open System Settings", "Cancel"],
						defaultId: 0,
						cancelId: 1,
					});
					if (response === 0) {
						await shell.openExternal(getMacPrivacySettingsUrl("microphone"));
					}
					try {
						if (captProc) captProc.kill();
					} catch {
						/* ignore */
					}
					setNativeScreenRecordingActive(false);
					setNativeCaptureProcess(null);
					setNativeCaptureTargetPath(null);
					setNativeCaptureSystemAudioPath(null);
					setNativeCaptureMicrophonePath(null);
					setNativeCaptureStopRequested(false);
					setNativeCapturePaused(false);
					return {
						success: false,
						message:
							"Microphone permission not granted. Please allow access in System Settings.",
						userNotified: true,
					};
				}

				recordNativeCaptureDiagnostics({
					backend: "mac-screencapturekit",
					phase: "start",
					sourceId: source?.id ?? null,
					sourceType: source?.sourceType ?? "unknown",
					helperPath: getNativeCaptureHelperBinaryPath(),
					outputPath: nativeCaptureTargetPath,
					systemAudioPath: nativeCaptureSystemAudioPath,
					microphonePath: nativeCaptureMicrophonePath,
					processOutput: nativeCaptureOutputBuffer.trim() || undefined,
					fileSizeBytes: await getFileSizeIfPresent(nativeCaptureTargetPath),
					error: String(error),
				});
				try {
					if (captProc) captProc.kill();
				} catch {
					// ignore cleanup failures
				}
				setNativeScreenRecordingActive(false);
				setNativeCaptureProcess(null);
				setNativeCaptureTargetPath(null);
				setNativeCaptureSystemAudioPath(null);
				setNativeCaptureMicrophonePath(null);
				setNativeCaptureStopRequested(false);
				setNativeCapturePaused(false);
				return {
					success: false,
					message: "Failed to start native ScreenCaptureKit recording",
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle("stop-native-screen-recording", async () => {
		const start = Date.now();
		console.log("[PERF:MAIN] Handler: stop-native-screen-recording: STARTED");
		try {
			// Windows native capture stop path
			if (process.platform === "win32") {
				return await stopWindowsNativeScreenRecording();
			}

			if (process.platform !== "darwin") {
				return {
					success: false,
					message: "Native screen recording is only available on macOS.",
				};
			}

			if (!nativeScreenRecordingActive) {
				const recovered = await recoverNativeMacCaptureOutput();
				if (recovered) {
					return recovered;
				}

				return { success: false, message: "No native screen recording is active." };
			}

			try {
				if (!nativeCaptureProcess) {
					throw new Error("Native capture helper process is not running");
				}

				const process = nativeCaptureProcess;
				const preferredVideoPath = nativeCaptureTargetPath;
				const preferredSystemAudioPath = nativeCaptureSystemAudioPath;
				const preferredMicrophonePath = nativeCaptureMicrophonePath;
				console.log(
					"[stop-native] Audio paths — system:",
					preferredSystemAudioPath,
					"mic:",
					preferredMicrophonePath,
				);
				setNativeCaptureStopRequested(true);
				process.stdin.write("stop\n");
				const tempVideoPath = await waitForNativeCaptureStop(process);
				console.log("[stop-native] Helper stopped, tempVideoPath:", tempVideoPath);
				setNativeCaptureProcess(null);
				setNativeScreenRecordingActive(false);
				setNativeCaptureTargetPath(null);
				setNativeCaptureSystemAudioPath(null);
				setNativeCaptureMicrophonePath(null);
				setNativeCaptureStopRequested(false);
				setNativeCapturePaused(false);

				const finalVideoPath = preferredVideoPath ?? tempVideoPath;
				if (tempVideoPath !== finalVideoPath) {
					await moveFileWithOverwrite(tempVideoPath, finalVideoPath);
				}

				if (preferredSystemAudioPath || preferredMicrophonePath) {
					console.log(
						"[stop-native] Attempting audio mux (merging separate tracks) into:",
						finalVideoPath,
					);
					try {
						await muxNativeMacRecordingWithAudio(
							finalVideoPath,
							preferredSystemAudioPath,
							preferredMicrophonePath,
						);
						console.log("[stop-native] Audio mux completed successfully");
					} catch (error) {
						console.warn(
							"[stop-native] Audio mux failed (video still has inline audio):",
							error,
						);
					}
				} else {
					console.log("[stop-native] No separate audio tracks to mux");
				}

				return await finalizeStoredVideo(finalVideoPath);
			} catch (error) {
				console.error("Failed to stop native ScreenCaptureKit recording:", error);
				const fallbackPath = nativeCaptureTargetPath;
				const fallbackSystemAudioPath = nativeCaptureSystemAudioPath;
				const fallbackMicrophonePath = nativeCaptureMicrophonePath;
				const fallbackFileSizeBytes = await getFileSizeIfPresent(fallbackPath);
				setNativeScreenRecordingActive(false);
				setNativeCaptureProcess(null);
				setNativeCaptureTargetPath(null);
				setNativeCaptureSystemAudioPath(null);
				setNativeCaptureMicrophonePath(null);
				setNativeCaptureStopRequested(false);
				setNativeCapturePaused(false);

				recordNativeCaptureDiagnostics({
					backend: "mac-screencapturekit",
					phase: "stop",
					sourceId: lastNativeCaptureDiagnostics?.sourceId ?? null,
					sourceType: lastNativeCaptureDiagnostics?.sourceType ?? "unknown",
					displayId: lastNativeCaptureDiagnostics?.displayId ?? null,
					displayBounds: lastNativeCaptureDiagnostics?.displayBounds ?? null,
					windowHandle: lastNativeCaptureDiagnostics?.windowHandle ?? null,
					helperPath: lastNativeCaptureDiagnostics?.helperPath ?? null,
					outputPath: fallbackPath,
					systemAudioPath: fallbackSystemAudioPath,
					microphonePath: fallbackMicrophonePath,
					osRelease: lastNativeCaptureDiagnostics?.osRelease,
					supported: lastNativeCaptureDiagnostics?.supported,
					helperExists: lastNativeCaptureDiagnostics?.helperExists,
					processOutput: nativeCaptureOutputBuffer.trim() || undefined,
					fileSizeBytes: fallbackFileSizeBytes,
					error: String(error),
				});

				// Try to recover: if the target file exists on disk, finalize with it
				if (fallbackPath) {
					try {
						await fs.access(fallbackPath);
						console.log(
							"[stop-native-screen-recording] Recovering with fallback path:",
							fallbackPath,
						);
						if (fallbackSystemAudioPath || fallbackMicrophonePath) {
							try {
								await muxNativeMacRecordingWithAudio(
									fallbackPath,
									fallbackSystemAudioPath,
									fallbackMicrophonePath,
								);
							} catch (muxError) {
								console.warn(
									"Failed to mux recovered native macOS audio into capture:",
									muxError,
								);
							}
						}
						return await finalizeStoredVideo(fallbackPath);
					} catch {
						// File doesn't exist or isn't accessible
					}
				}

				const recovered = await recoverNativeMacCaptureOutput();
				if (recovered) {
					return recovered;
				}

				return {
					success: false,
					message: "Failed to stop native ScreenCaptureKit recording",
					error: String(error),
				};
			}
		} finally {
			console.log(
				`[PERF:MAIN] Handler: stop-native-screen-recording: COMPLETED in ${Date.now() - start}ms`,
			);
		}
	});

	ipcMain.handle("recover-native-screen-recording", async () => {
		if (process.platform !== "darwin") {
			return {
				success: false,
				message: "Native screen recording recovery is only available on macOS.",
			};
		}

		const recovered = await recoverNativeMacCaptureOutput();
		if (recovered) {
			return recovered;
		}

		return {
			success: false,
			message: "No recoverable native macOS recording output was found.",
		};
	});

	ipcMain.handle("pause-native-screen-recording", async () => {
		if (process.platform === "win32") {
			if (!windowsNativeCaptureActive || !windowsCaptureProcess) {
				return { success: false, message: "No native Windows screen recording is active." };
			}

			if (windowsCapturePaused) {
				return { success: true };
			}

			try {
				windowsCaptureProcess.stdin.write("pause\n");
				setWindowsCapturePaused(true);
				return { success: true };
			} catch (error) {
				return {
					success: false,
					message: "Failed to pause native Windows capture",
					error: String(error),
				};
			}
		}

		if (process.platform !== "darwin") {
			return {
				success: false,
				message: "Native screen recording is only available on macOS.",
			};
		}

		if (!nativeScreenRecordingActive || !nativeCaptureProcess) {
			return { success: false, message: "No native screen recording is active." };
		}

		if (nativeCapturePaused) {
			return { success: true };
		}

		try {
			const commandApplied = waitForNativeCaptureCommand(
				nativeCaptureProcess,
				"Recording paused",
			);
			nativeCaptureProcess.stdin.write("pause\n");
			await commandApplied;
			setNativeCapturePaused(true);
			return { success: true };
		} catch (error) {
			return {
				success: false,
				message: "Failed to pause native screen recording",
				error: String(error),
			};
		}
	});

	ipcMain.handle("resume-native-screen-recording", async () => {
		if (process.platform === "win32") {
			if (!windowsNativeCaptureActive || !windowsCaptureProcess) {
				return { success: false, message: "No native Windows screen recording is active." };
			}

			if (!windowsCapturePaused) {
				return { success: true };
			}

			try {
				windowsCaptureProcess.stdin.write("resume\n");
				setWindowsCapturePaused(false);
				return { success: true };
			} catch (error) {
				return {
					success: false,
					message: "Failed to resume native Windows capture",
					error: String(error),
				};
			}
		}

		if (process.platform !== "darwin") {
			return {
				success: false,
				message: "Native screen recording is only available on macOS.",
			};
		}

		if (!nativeScreenRecordingActive || !nativeCaptureProcess) {
			return { success: false, message: "No native screen recording is active." };
		}

		if (!nativeCapturePaused) {
			return { success: true };
		}

		try {
			const commandApplied = waitForNativeCaptureCommand(
				nativeCaptureProcess,
				"Recording resumed",
			);
			nativeCaptureProcess.stdin.write("resume\n");
			await commandApplied;
			setNativeCapturePaused(false);
			return { success: true };
		} catch (error) {
			return {
				success: false,
				message: "Failed to resume native screen recording",
				error: String(error),
			};
		}
	});

	ipcMain.handle("get-system-cursor-assets", async () => {
		try {
			return { success: true, cursors: await getSystemCursorAssets() };
		} catch (error) {
			console.error("Failed to load system cursor assets:", error);
			return { success: false, cursors: {}, error: String(error) };
		}
	});

	ipcMain.handle("is-native-windows-capture-available", async () => {
		return { available: await isNativeWindowsCaptureAvailable() };
	});

	ipcMain.handle("get-last-native-capture-diagnostics", async () => {
		return { success: true, diagnostics: lastNativeCaptureDiagnostics };
	});

	ipcMain.handle("get-video-audio-fallback-paths", async (_event, videoPath: string) => {
		if (!videoPath) {
			return { success: true, paths: [], startDelayMsByPath: {} };
		}

		try {
			const { paths, startDelayMsByPath } = await getCompanionAudioFallbackInfo(videoPath);
			await Promise.all([
				rememberApprovedLocalReadPath(videoPath),
				...paths.map((fallbackPath) => rememberApprovedLocalReadPath(fallbackPath)),
			]);
			return { success: true, paths, startDelayMsByPath };
		} catch (error) {
			console.error("Failed to resolve companion audio fallback paths:", error);
			return { success: false, paths: [], startDelayMsByPath: {}, error: String(error) };
		}
	});

	ipcMain.handle("mux-native-windows-recording", async (_event, expectedDurationMs?: number) => {
		const start = Date.now();
		console.log("[PERF:MAIN] Handler: mux-native-windows-recording: STARTED");
		try {
			const videoPath = windowsPendingVideoPath;
			const orphanedMicAudioPath = windowsOrphanedMicAudioPath;
			const diagnosticsSystemAudioPath = windowsSystemAudioPath;
			const diagnosticsMicAudioPath = windowsMicAudioPath;
			setWindowsPendingVideoPath(null);
			setWindowsOrphanedMicAudioPath(null);

			if (!videoPath) {
				return { success: false, message: "No native Windows video pending for mux" };
			}

			try {
				await writeWindowsRecordingDiagnostics(videoPath, {
					phase: "mux-start",
					expectedDurationMs,
					outputPath: videoPath,
					systemAudioPath: diagnosticsSystemAudioPath,
					microphonePath: diagnosticsMicAudioPath,
					details: {
						hasSystemAudio: Boolean(diagnosticsSystemAudioPath),
						hasMicrophone: Boolean(diagnosticsMicAudioPath),
						hasOrphanedMicrophone: Boolean(orphanedMicAudioPath),
					},
				});
				console.log("[mux-win] Optimization active: skipping video padding.");

				let muxDetails: unknown = null;
				if (diagnosticsSystemAudioPath || diagnosticsMicAudioPath) {
					muxDetails = await muxNativeWindowsVideoWithAudio(
						videoPath,
						diagnosticsSystemAudioPath,
						diagnosticsMicAudioPath,
					);
					setWindowsSystemAudioPath(null);
					setWindowsMicAudioPath(null);
				}

				recordNativeCaptureDiagnostics({
					backend: "windows-wgc",
					phase: "mux",
					outputPath: videoPath,
					fileSizeBytes: await getFileSizeIfPresent(videoPath),
				});
				await writeWindowsRecordingDiagnostics(videoPath, {
					phase: "mux-complete",
					expectedDurationMs,
					outputPath: videoPath,
					systemAudioPath: diagnosticsSystemAudioPath,
					microphonePath: diagnosticsMicAudioPath,
					details: {
						fileSizeBytes: await getFileSizeIfPresent(videoPath),
						mux: muxDetails,
					},
				});
				await cleanupWindowsOrphanedMicAudioPath(orphanedMicAudioPath);
				return await finalizeStoredVideo(videoPath);
			} catch (error) {
				console.error("Failed to mux native Windows recording:", error);
				recordNativeCaptureDiagnostics({
					backend: "windows-wgc",
					phase: "mux",
					outputPath: videoPath,
					systemAudioPath: diagnosticsSystemAudioPath,
					microphonePath: diagnosticsMicAudioPath,
					fileSizeBytes: await getFileSizeIfPresent(videoPath),
					error: String(error),
				});
				await writeWindowsRecordingDiagnostics(videoPath, {
					phase: "mux-error",
					expectedDurationMs,
					outputPath: videoPath,
					systemAudioPath: diagnosticsSystemAudioPath,
					microphonePath: diagnosticsMicAudioPath,
					error: String(error),
					details: {
						fileSizeBytes: await getFileSizeIfPresent(videoPath),
					},
				});
				setWindowsSystemAudioPath(null);
				setWindowsMicAudioPath(null);
				await cleanupWindowsOrphanedMicAudioPath(orphanedMicAudioPath);
				try {
					return await finalizeStoredVideo(videoPath);
				} catch {
					try {
						await validateRecordedVideo(videoPath);
						return {
							success: false,
							path: videoPath,
							message: "Failed to mux native Windows recording",
							error: String(error),
						};
					} catch {
						// The fallback path is not safely playable; surface the original mux error.
					}

					return {
						success: false,
						message: "Failed to mux native Windows recording",
						error: String(error),
					};
				}
			}
		} finally {
			console.log(
				`[PERF:MAIN] Handler: mux-native-windows-recording: COMPLETED in ${Date.now() - start}ms`,
			);
		}
	});

	ipcMain.handle("start-ffmpeg-recording", async (_, source: SelectedSource) => {
		if (ffmpegCaptureProcess) {
			return { success: false, message: "An FFmpeg recording is already active." };
		}

		try {
			const recordingsDir = await getRecordingOutputDir();
			const ffmpegPath = getFfmpegBinaryPath();
			const outputPath = path.join(recordingsDir, `recording-${Date.now()}.mp4`);
			const args = await buildFfmpegCaptureArgs(source, outputPath);

			setFfmpegCaptureOutputBuffer("");
			setFfmpegCaptureTargetPath(outputPath);
			const ffProc = spawn(ffmpegPath, args, {
				...HIDDEN_WINDOW_OPTIONS,
				cwd: recordingsDir,
				stdio: ["pipe", "pipe", "pipe"],
			});
			setFfmpegCaptureProcess(ffProc);

			ffProc.stdout.on("data", (chunk: Buffer) => {
				setFfmpegCaptureOutputBuffer(ffmpegCaptureOutputBuffer + chunk.toString());
			});
			ffProc.stderr.on("data", (chunk: Buffer) => {
				setFfmpegCaptureOutputBuffer(ffmpegCaptureOutputBuffer + chunk.toString());
			});

			await waitForFfmpegCaptureStart(ffProc);
			setFfmpegScreenRecordingActive(true);
			return { success: true };
		} catch (error) {
			console.error("Failed to start FFmpeg recording:", error);
			setFfmpegScreenRecordingActive(false);
			setFfmpegCaptureProcess(null);
			setFfmpegCaptureTargetPath(null);
			return {
				success: false,
				message: "Failed to start FFmpeg recording",
				error: String(error),
			};
		}
	});

	ipcMain.handle("stop-ffmpeg-recording", async () => {
		if (!ffmpegScreenRecordingActive) {
			return { success: false, message: "No FFmpeg recording is active." };
		}

		try {
			if (!ffmpegCaptureProcess || !ffmpegCaptureTargetPath) {
				throw new Error("FFmpeg process is not running");
			}

			const process = ffmpegCaptureProcess;
			const outputPath = ffmpegCaptureTargetPath;
			process.stdin.write("q\n");
			const finalVideoPath = await waitForFfmpegCaptureStop(process, outputPath);

			setFfmpegCaptureProcess(null);
			setFfmpegCaptureTargetPath(null);
			setFfmpegScreenRecordingActive(false);

			return await finalizeStoredVideo(finalVideoPath);
		} catch (error) {
			console.error("Failed to stop FFmpeg recording:", error);
			try {
				ffmpegCaptureProcess?.kill();
			} catch {
				// ignore cleanup failures
			}
			setFfmpegCaptureProcess(null);
			setFfmpegCaptureTargetPath(null);
			setFfmpegScreenRecordingActive(false);
			return {
				success: false,
				message: "Failed to stop FFmpeg recording",
				error: String(error),
			};
		}
	});

	ipcMain.handle(
		"store-microphone-sidecar",
		async (
			_,
			audioData: ArrayBuffer,
			videoPath: string,
			options?: {
				startDelayMs?: number;
				browserMicrophoneProfile?: string;
				requestedBrowserMicrophoneProfile?: string | null;
				requestedConstraints?: unknown;
				mediaTrackSettings?: Record<string, boolean | number | string>;
				audioInputDevices?: unknown;
				mediaRecorder?: unknown;
				chunkEvents?: unknown;
				pauseIntervals?: unknown;
			},
		) => {
			const baseName = videoPath.replace(/\.[^.]+$/, "");
			const sidecarPath = `${baseName}.mic.wav`;
			const sourceWebmPath = `${baseName}.mic.source.webm`;
			const tempWebmPath = `${sourceWebmPath}.tmp`;

			try {
				await fs.writeFile(tempWebmPath, Buffer.from(audioData));
				await execFileAsync(
					getFfmpegBinaryPath(),
					[
						"-y",
						"-hide_banner",
						"-nostdin",
						"-nostats",
						"-i",
						tempWebmPath,
						"-vn",
						"-ac",
						"1",
						"-ar",
						"48000",
						"-af",
						[
							...getBrowserMicSidecarFilters(options?.browserMicrophoneProfile),
							"aresample=async=1:first_pts=0",
						].join(","),
						"-c:a",
						"pcm_s16le",
						sidecarPath,
					],
					{ ...HIDDEN_WINDOW_OPTIONS, timeout: 120000, maxBuffer: 10 * 1024 * 1024 },
				);
				if (shouldKeepRecordingAudioSidecars()) {
					await fs.rename(tempWebmPath, sourceWebmPath).catch(async () => {
						await fs.copyFile(tempWebmPath, sourceWebmPath);
						await fs.rm(tempWebmPath, { force: true });
					});
				} else {
					await fs.rm(tempWebmPath, { force: true });
				}
				const startDelayMs = options?.startDelayMs;
				const mediaTrackSettings = pickPrimitiveRecord(options?.mediaTrackSettings);
				const audioInputDevices = pickAudioInputDevices(options?.audioInputDevices);
				const mediaRecorder = isRecord(options?.mediaRecorder)
					? {
							...(typeof options.mediaRecorder.mimeType === "string"
								? { mimeType: options.mediaRecorder.mimeType }
								: {}),
							...(typeof options.mediaRecorder.audioBitsPerSecond === "number"
								? {
										audioBitsPerSecond: Math.round(
											options.mediaRecorder.audioBitsPerSecond,
										),
									}
								: {}),
							...(typeof options.mediaRecorder.timesliceMs === "number"
								? { timesliceMs: Math.round(options.mediaRecorder.timesliceMs) }
								: {}),
						}
					: null;
				const chunkEvents = pickMicrophoneChunkEvents(options?.chunkEvents);
				const pauseIntervals = pickMicrophonePauseIntervals(options?.pauseIntervals);
				const chunkTiming =
					chunkEvents || pauseIntervals
						? summarizeMicrophoneChunkTiming(
								chunkEvents,
								pauseIntervals,
								mediaRecorder?.timesliceMs,
							)
						: null;
				const metadata = {
					...(Number.isFinite(startDelayMs) && (startDelayMs ?? 0) >= 0
						? { startDelayMs: Math.round(startDelayMs ?? 0) }
						: {}),
					...(typeof options?.browserMicrophoneProfile === "string"
						? { browserMicrophoneProfile: options.browserMicrophoneProfile }
						: {}),
					...(typeof options?.requestedBrowserMicrophoneProfile === "string"
						? {
								requestedBrowserMicrophoneProfile:
									options.requestedBrowserMicrophoneProfile,
							}
						: {}),
					...(isRecord(options?.requestedConstraints)
						? { requestedConstraints: options.requestedConstraints }
						: {}),
					...(mediaTrackSettings ? { mediaTrackSettings } : {}),
					...(audioInputDevices ? { audioInputDevices } : {}),
					...(mediaRecorder && Object.keys(mediaRecorder).length > 0
						? { mediaRecorder }
						: {}),
					...(chunkEvents ? { chunkEvents } : {}),
					...(pauseIntervals ? { pauseIntervals } : {}),
					...(chunkTiming ? { chunkTiming } : {}),
				};
				if (Object.keys(metadata).length > 0) {
					try {
						await fs.writeFile(`${sidecarPath}.json`, JSON.stringify(metadata));
					} catch (metadataError) {
						console.warn(
							"Failed to store microphone sidecar timing metadata:",
							metadataError,
						);
					}
				}
				await writeRecordingDiagnosticsSnapshot(videoPath, {
					backend: "browser-store",
					phase: "mic-sidecar",
					outputPath: videoPath,
					microphonePath: sidecarPath,
					details: {
						sourceBytes: audioData.byteLength,
						sourceWebmPath: shouldKeepRecordingAudioSidecars() ? sourceWebmPath : null,
						metadata,
					},
				}).catch((diagnosticsError) => {
					console.warn(
						"Failed to write microphone sidecar diagnostics:",
						diagnosticsError,
					);
				});
				return { success: true, path: sidecarPath };
			} catch (error) {
				await Promise.all([
					fs.rm(tempWebmPath, { force: true }).catch(() => undefined),
					fs.rm(sidecarPath, { force: true }).catch(() => undefined),
				]);
				console.error("Failed to store microphone sidecar:", error);
				return { success: false, error: String(error) };
			}
		},
	);

	void getRecordingOutputDir()
		.then((dir) =>
			recoverBrowserCaptures(
				dir,
				getFfmpegBinaryPath(),
				validateRecordedVideo,
				reviewInterruptedCapture,
			),
		)
		.then((paths) => {
			if (paths.length) console.info("Recovered interrupted recordings:", paths.length);
		})
		.catch((error) => console.warn("Could not check interrupted recordings", error));

	type Capture = Awaited<ReturnType<typeof beginBrowserCapture>>;
	const active = new WeakMap<Electron.WebContents, { capture: Capture; detach: () => void }>();
	ipcMain.handle("browser-capture-open", async ({ sender }, fileName: string) => {
		const capture = await beginBrowserCapture(await getRecordingOutputDir(), fileName);
		if (active.has(sender) || sender.isDestroyed() || sender.isCrashed()) {
			await capture.close(true);
			throw new Error("Recording window unavailable or already recording");
		}
		const detach = () => {
			sender.off("destroyed", abandoned);
			sender.off("render-process-gone", abandoned);
			sender.off("did-start-navigation", navigation);
		};
		const abandoned = () => {
			detach();
			if (active.get(sender)?.capture !== capture) return;
			active.delete(sender);
			void capture
				.close(false)
				.then(() => capture.save(getFfmpegBinaryPath(), validateRecordedVideo))
				.catch((error) => console.warn("Kept interrupted recording", error));
		};
		const navigation = (_event: unknown, _url: string, inPlace: boolean, main: boolean) => {
			if (main && !inPlace) abandoned();
		};
		sender.once("destroyed", abandoned);
		sender.once("render-process-gone", abandoned);
		sender.on("did-start-navigation", navigation);
		active.set(sender, { capture, detach });
		return capture.id;
	});
	ipcMain.handle("browser-capture-append", ({ sender }, id: string, data: ArrayBuffer) => {
		const capture = active.get(sender)?.capture;
		if (
			!capture ||
			capture.id !== id ||
			!(data instanceof ArrayBuffer) ||
			data.byteLength > 4 * 1024 * 1024
		)
			throw new Error("Invalid capture");
		return capture.append(data);
	});
	ipcMain.handle("browser-capture-abandon", async ({ sender }, id: string) => {
		const entry = active.get(sender);
		if (!entry || entry.capture.id !== id) throw new Error("Invalid capture");
		// Unblock the next take even when closing a stalled disk takes longer.
		// Keep the .part for recovery and never publish it as a complete take.
		active.delete(sender);
		entry.detach();
		await entry.capture.close(false);
	});
	ipcMain.handle("browser-capture-close", async ({ sender }, id: string, discard: boolean) => {
		const entry = active.get(sender);
		if (!entry || entry.capture.id !== id || typeof discard !== "boolean")
			throw new Error("Invalid capture");
		active.delete(sender);
		entry.detach();
		await entry.capture.close(discard);
		if (discard) return { success: true };
		const output = await entry.capture.save(getFfmpegBinaryPath(), validateRecordedVideo);
		return finalizeStoredVideo(output);
	});

	ipcMain.handle("store-recorded-video", async (_, videoData: ArrayBuffer, fileName: unknown) => {
		try {
			const recordingsDir = await getRecordingOutputDir();
			const videoPath = await storeCompleteRecording(recordingsDir, fileName, videoData);
			return await finalizeStoredVideo(videoPath);
		} catch (error) {
			console.error("Failed to store video:", error);
			return {
				success: false,
				message: "Failed to store video",
				error: String(error),
			};
		}
	});

	ipcMain.handle("get-recorded-video-path", async () => {
		try {
			// New footage lives in the cache folder, but recordings made before that
			// change are still in the root, so both are searched.
			const rootDir = await getRecordingsDir();
			const directories = [path.join(rootDir, "Cache"), rootDir];
			const entries: Array<{ name: string; directory: string }> = [];
			for (const directory of directories) {
				const found = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
				for (const entry of found) {
					if (entry.isFile()) {
						entries.push({ name: entry.name, directory });
					}
				}
			}
			const candidates = await Promise.all(
				entries
					.filter((entry) => /^recording-\d+\.(webm|mov|mp4)$/i.test(entry.name))
					.map(async (entry) => {
						const fullPath = path.join(entry.directory, entry.name);
						const stat = await fs.stat(fullPath).catch(() => null);
						return stat ? { path: fullPath, mtimeMs: stat.mtimeMs } : null;
					}),
			);
			const sortedCandidates = candidates
				.filter(
					(candidate): candidate is { path: string; mtimeMs: number } =>
						candidate !== null,
				)
				.sort((left, right) => right.mtimeMs - left.mtimeMs);

			for (const candidate of sortedCandidates) {
				try {
					await validateRecordedVideo(candidate.path);
					return { success: true, path: candidate.path };
				} catch (error) {
					console.warn(
						"Skipping unusable recovered recording candidate:",
						candidate.path,
						error,
					);
				}
			}

			if (sortedCandidates.length === 0) {
				return { success: false, message: "No recorded video found" };
			}

			return { success: false, message: "No usable recorded video found" };
		} catch (error) {
			console.error("Failed to get video path:", error);
			return { success: false, message: "Failed to get video path", error: String(error) };
		}
	});

	ipcMain.handle("set-recording-state", (_, recording: boolean) => {
		if (recording) {
			stopCursorCapture();
			stopInteractionCapture();
			startWindowBoundsCapture();
			void startNativeCursorMonitor();
			setIsCursorCaptureActive(true);
			setActiveCursorSamples([]);
			setPendingCursorSamples([]);
			resetKeycastCapture();
			setCursorCaptureStartTimeMs(Date.now());
			resetCursorCaptureClock();
			setLinuxCursorScreenPoint(null);
			setLastLeftClick(null);
			sampleCursorPoint();
			startCursorSampling();
			void startInteractionCapture();
		} else {
			setIsCursorCaptureActive(false);
			stopCursorCapture();
			stopInteractionCapture();
			stopWindowBoundsCapture();
			stopNativeCursorMonitor();
			void showCursor();
			setLinuxCursorScreenPoint(null);
			resetCursorCaptureClock();
			snapshotCursorTelemetryForPersistence();
			setActiveCursorSamples([]);
		}

		const source = selectedSource || { name: "Screen" };
		BrowserWindow.getAllWindows().forEach((window) => {
			if (!window.isDestroyed()) {
				window.webContents.send("recording-state-changed", {
					recording,
					sourceName: source.name,
				});
			}
		});

		if (onRecordingStateChange) {
			onRecordingStateChange(recording, source.name);
		}
	});

	ipcMain.handle("pause-cursor-capture", (_, pausedAtMs?: unknown) => {
		pauseCursorCaptureAtBoundary(normalizeRendererTimestampMs(pausedAtMs));
		return { success: true };
	});

	ipcMain.handle("resume-cursor-capture", (_, resumedAtMs?: unknown) => {
		resumeCursorCapture(normalizeRendererTimestampMs(resumedAtMs));
		sampleCursorPoint();
		return { success: true };
	});

	ipcMain.handle("get-cursor-telemetry", async (_, videoPath?: string) => {
		const targetVideoPath = normalizeVideoSourcePath(videoPath ?? currentVideoPath);
		if (!targetVideoPath) {
			return { success: true, samples: [], keyEvents: [] };
		}

		const telemetryPath = getTelemetryPathForVideo(targetVideoPath);
		try {
			const content = await fs.readFile(telemetryPath, "utf-8");
			const parsed = parseJsonWithByteOrderMark<unknown>(content);
			const samples = normalizeCursorTelemetrySamples(parsed);
			const keyEvents = normalizeKeycastTelemetry(parsed);

			return { success: true, samples, keyEvents };
		} catch (error) {
			const nodeError = error as NodeJS.ErrnoException;
			if (nodeError.code === "ENOENT") {
				return { success: true, samples: [], keyEvents: [] };
			}
			console.error("Failed to load cursor telemetry:", error);
			return {
				success: false,
				message: "Failed to load cursor telemetry",
				error: String(error),
				samples: [],
				keyEvents: [],
			};
		}
	});

	ipcMain.handle(
		"set-cursor-telemetry",
		async (_, videoPath: string | undefined, samples: CursorTelemetryPoint[]) => {
			const targetVideoPath = normalizeVideoSourcePath(videoPath ?? currentVideoPath);
			if (!targetVideoPath) {
				return {
					success: false,
					samples: [],
					message: "No video path available for cursor telemetry",
					error: "Missing video path",
				};
			}

			try {
				const normalizedSamples = await writeCursorTelemetry(targetVideoPath, samples);
				return { success: true, samples: normalizedSamples };
			} catch (error) {
				console.error("Failed to save cursor telemetry:", error);
				return {
					success: false,
					samples: [],
					message: "Failed to save cursor telemetry",
					error: String(error),
				};
			}
		},
	);
}
