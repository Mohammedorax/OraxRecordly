import { fixWebmDuration } from "@fix-webm-duration/fix";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";
import { useScopedT } from "@/contexts/I18nContext";
import { formatBytesForMessage } from "@/lib/diskSpace";
import { checkCaptureDiskSpace } from "@/lib/diskSpaceGuard";
import { getEffectiveRecordingDurationMs } from "@/lib/mediaTiming";
import { loadRecordingLimits } from "@/lib/recordingLimits";
import { createBrowserRecordingWriter } from "./browserRecordingWriter";
import { capturePacing } from "./capturePacing";
import { monitorCaptureSpace } from "./captureSpaceMonitor";
import { prepareCaptureTrack } from "./prepareCaptureTrack";
import {
	getVideoExtensionForMimeType,
	isWebmMimeType,
	selectRecordingMimeType,
} from "./recordingMimeType";

const TARGET_FRAME_RATE = 60;
const TARGET_WIDTH = 3840;
const TARGET_HEIGHT = 2160;
const FOUR_K_PIXELS = TARGET_WIDTH * TARGET_HEIGHT;
const QHD_WIDTH = 2560;
const QHD_HEIGHT = 1440;
const QHD_PIXELS = QHD_WIDTH * QHD_HEIGHT;
const BITRATE_4K = 45_000_000;
const BITRATE_QHD = 28_000_000;
const BITRATE_BASE = 18_000_000;
const HIGH_FRAME_RATE_THRESHOLD = 60;
const HIGH_FRAME_RATE_BOOST = 1.7;
const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;
const CODEC_ALIGNMENT = 2;
const RECORDER_TIMESLICE_MS = 250;
const BITS_PER_MEGABIT = 1_000_000;
const MIN_FRAME_RATE = 30;
const CHROME_MEDIA_SOURCE = "desktop";
const RECORDING_FILE_PREFIX = "recording-";
const AUDIO_BITRATE_VOICE = 128_000;
const AUDIO_BITRATE_SYSTEM = 192_000;
const MIC_GAIN_BOOST = 1.4;
const MICROPHONE_FALLBACK_ERROR_TOAST_ID = "recording-microphone-fallback-error";
const MICROPHONE_SIDECAR_ERROR_TOAST_ID = "recording-microphone-sidecar-error";
export type BrowserMicrophoneProfile =
	| "processed"
	| "no-agc"
	| "no-echo"
	| "no-noise-suppression"
	| "raw";
type BrowserCaptureCursorMode = "always" | "never";
export type BrowserCaptureCursorPolicy = {
	streamCursor: BrowserCaptureCursorMode;
	hideOsCursorBeforeRecording: boolean;
	hideEditorOverlayCursorByDefault: boolean;
};
const DEFAULT_BROWSER_MICROPHONE_PROFILE: BrowserMicrophoneProfile = "processed";
const BROWSER_MICROPHONE_PROFILES = new Set<BrowserMicrophoneProfile>([
	"processed",
	"no-agc",
	"no-echo",
	"no-noise-suppression",
	"raw",
]);
type MicrophoneTrackSettingsSnapshot = Partial<
	Pick<
		MediaTrackSettings,
		| "autoGainControl"
		| "channelCount"
		| "deviceId"
		| "echoCancellation"
		| "groupId"
		| "noiseSuppression"
		| "sampleRate"
		| "sampleSize"
	>
> & {
	trackId?: string;
	trackLabel?: string;
	trackEnabled?: boolean;
	trackMuted?: boolean;
	trackReadyState?: MediaStreamTrackState;
};
type MicrophoneAudioInputDeviceSnapshot = {
	deviceId: string;
	groupId?: string;
	label: string;
};
type MicrophoneFallbackChunkEvent = {
	index: number;
	size: number;
	elapsedMs: number;
	deltaMs: number | null;
	recordedElapsedMs: number;
	recordedDeltaMs: number | null;
};
type MicrophoneFallbackPauseInterval = {
	startElapsedMs: number;
	endElapsedMs?: number;
	durationMs?: number;
};
type MicrophoneFallbackRecorderMetadata = {
	mimeType: string;
	audioBitsPerSecond: number;
	timesliceMs: number;
};
type MicrophoneSidecarOptions = {
	startDelayMs?: number;
	browserMicrophoneProfile?: BrowserMicrophoneProfile;
	requestedBrowserMicrophoneProfile?: string | null;
	requestedConstraints?: MediaStreamConstraints;
	mediaTrackSettings?: MicrophoneTrackSettingsSnapshot;
	audioInputDevices?: MicrophoneAudioInputDeviceSnapshot[];
	mediaRecorder?: MicrophoneFallbackRecorderMetadata;
	chunkEvents?: MicrophoneFallbackChunkEvent[];
	pauseIntervals?: MicrophoneFallbackPauseInterval[];
};
const LINUX_PORTAL_SOURCE: ProcessedDesktopSource = {
	id: "screen:linux-portal",
	name: "Linux Portal",
	display_id: "",
	thumbnail: null,
	appIcon: null,
	sourceType: "screen",
};

type DesktopCaptureMediaDevices = {
	getUserMedia: (constraints: unknown) => Promise<MediaStream>;
	getDisplayMedia: (constraints: unknown) => Promise<MediaStream>;
};

type UseScreenRecorderReturn = {
	recording: boolean;
	paused: boolean;
	finalizing: boolean;
	countdownActive: boolean;
	toggleRecording: () => void;
	stopRecording: () => void;
	microphoneMeterTrack: MediaStreamTrack | null;
	systemMeterTrack: MediaStreamTrack | null;
	getCapturedBytes: () => number | null;
	getAvailableCaptureBytes: () => number | null;
	getCaptureDrops: () => number | null;
	pauseRecording: () => void;
	resumeRecording: () => void;
	cancelRecording: () => void;
	preparePermissions: (options?: { startup?: boolean }) => Promise<boolean>;
	isMacOS: boolean;
	microphoneEnabled: boolean;
	setMicrophoneEnabled: (enabled: boolean) => void;
	microphoneVoiceProcessing: boolean;
	canChangeVoiceProcessing: boolean;
	setMicrophoneVoiceProcessing: (enabled: boolean) => void;
	microphoneDeviceId: string | undefined;
	setMicrophoneDeviceId: (deviceId: string | undefined) => void;
	systemAudioEnabled: boolean;
	setSystemAudioEnabled: (enabled: boolean) => void;
	countdownDelay: number;
	setCountdownDelay: (delay: number) => void;
	/** Region drawn for this recording, or null for the whole screen. */
	captureRegion: { x: number; y: number; width: number; height: number } | null;
	selectCaptureRegion: (
		displayId?: string,
	) => Promise<{ x: number; y: number; width: number; height: number } | null>;
	clearCaptureRegion: () => void;
};

function getErrorMessage(error: unknown, fallback = "An unexpected error occurred") {
	if (error instanceof Error && error.message) {
		return error.message;
	}

	if (typeof error === "string" && error.trim().length > 0) {
		return error;
	}

	if (typeof error === "object" && error !== null) {
		try {
			const serialized = JSON.stringify(error);
			if (serialized && serialized !== "{}") {
				return serialized;
			}
		} catch {
			// Ignore stringify failures and fall through to a generic message.
		}

		if (typeof (error as { toString?: () => string }).toString === "function") {
			const stringified = (error as { toString: () => string }).toString();
			if (stringified && stringified !== "[object Object]") {
				return stringified;
			}
		}
	}

	return fallback;
}

export function normalizeBrowserMicrophoneProfile(value?: string | null): BrowserMicrophoneProfile {
	const normalized = value?.trim().toLowerCase();
	return normalized && BROWSER_MICROPHONE_PROFILES.has(normalized as BrowserMicrophoneProfile)
		? (normalized as BrowserMicrophoneProfile)
		: DEFAULT_BROWSER_MICROPHONE_PROFILE;
}

export function resolveBrowserCaptureCursorPolicy({
	nativeWindowsCaptureStartFailed = false,
}: {
	nativeWindowsCaptureStartFailed?: boolean;
} = {}): BrowserCaptureCursorPolicy {
	if (nativeWindowsCaptureStartFailed) {
		// If WGC already failed, avoid the telemetry overlay path that can lag on
		// constrained Windows systems; keep the browser-captured cursor instead.
		return {
			streamCursor: "always",
			hideOsCursorBeforeRecording: false,
			hideEditorOverlayCursorByDefault: true,
		};
	}

	return {
		streamCursor: "never",
		hideOsCursorBeforeRecording: true,
		hideEditorOverlayCursorByDefault: true,
	};
}

export function shouldUseNativeWindowsCaptureForSource(
	source: Pick<ProcessedDesktopSource, "id"> | null | undefined,
): boolean {
	return source?.id?.startsWith("screen:") === true || source?.id?.startsWith("window:") === true;
}

export function createProcessedMicrophoneConstraints(
	microphoneDeviceId?: string,
	profile: BrowserMicrophoneProfile = DEFAULT_BROWSER_MICROPHONE_PROFILE,
): MediaStreamConstraints {
	const normalizedProfile = normalizeBrowserMicrophoneProfile(profile);
	const audio: MediaTrackConstraints = {
		echoCancellation: normalizedProfile !== "no-echo" && normalizedProfile !== "raw",
		noiseSuppression:
			normalizedProfile !== "no-noise-suppression" && normalizedProfile !== "raw",
		autoGainControl: normalizedProfile !== "no-agc" && normalizedProfile !== "raw",
		channelCount: { ideal: 1 },
		sampleRate: { ideal: 48000 },
	};

	if (microphoneDeviceId) {
		audio.deviceId = { exact: microphoneDeviceId };
	}

	return { audio, video: false };
}

export function createBrowserRecordingOptions({
	audioBitsPerSecond,
	mimeType,
	videoBitsPerSecond,
}: {
	audioBitsPerSecond?: number;
	mimeType?: string;
	videoBitsPerSecond: number;
}): MediaRecorderOptions {
	const options: MediaRecorderOptions = {
		videoBitsPerSecond,
		bitsPerSecond: videoBitsPerSecond + (audioBitsPerSecond ?? 0),
	};

	if (audioBitsPerSecond !== undefined) {
		options.audioBitsPerSecond = audioBitsPerSecond;
	}

	if (mimeType) {
		options.mimeType = mimeType;
	}

	return options;
}

type NativeCaptureStopResult = {
	success: boolean;
	path?: string;
	error?: string;
	message?: string;
};

export type DiscardNativeCaptureResult = {
	stopSucceeded: boolean;
	deleteSucceeded: boolean;
	path?: string;
	error?: unknown;
};

export async function stopAndDiscardNativeCapture({
	stopNativeScreenRecording,
	deleteRecordingFile,
}: {
	stopNativeScreenRecording: () => Promise<NativeCaptureStopResult>;
	deleteRecordingFile: (path: string) => Promise<unknown>;
}): Promise<DiscardNativeCaptureResult> {
	let stoppedResult: NativeCaptureStopResult;
	try {
		stoppedResult = await stopNativeScreenRecording();
	} catch (error) {
		return { stopSucceeded: false, deleteSucceeded: false, error };
	}

	if (!stoppedResult.success) {
		return {
			stopSucceeded: false,
			deleteSucceeded: false,
			error: stoppedResult.error ?? stoppedResult.message,
		};
	}

	if (!stoppedResult.path) {
		return { stopSucceeded: true, deleteSucceeded: true };
	}

	try {
		const deletion = await deleteRecordingFile(stoppedResult.path);
		if (
			deletion &&
			typeof deletion === "object" &&
			"success" in deletion &&
			deletion.success === false
		) {
			throw new Error("Could not delete the cancelled capture");
		}
		return {
			stopSucceeded: true,
			deleteSucceeded: true,
			path: stoppedResult.path,
		};
	} catch (error) {
		return {
			stopSucceeded: true,
			deleteSucceeded: false,
			path: stoppedResult.path,
			error,
		};
	}
}

function createMicrophoneTrackSettingsSnapshot(
	stream: MediaStream,
): MicrophoneTrackSettingsSnapshot | null {
	const track = stream.getAudioTracks()[0];
	const settings = track?.getSettings?.();
	if (!track || !settings) {
		return null;
	}

	const snapshot: MicrophoneTrackSettingsSnapshot = {
		trackId: track.id,
		trackLabel: track.label,
		trackEnabled: track.enabled,
		trackMuted: track.muted,
		trackReadyState: track.readyState,
	};
	for (const key of [
		"autoGainControl",
		"channelCount",
		"deviceId",
		"echoCancellation",
		"groupId",
		"noiseSuppression",
		"sampleRate",
		"sampleSize",
	] as const) {
		const value = settings[key];
		if (value !== undefined) {
			snapshot[key] = value as never;
		}
	}

	return Object.keys(snapshot).length > 0 ? snapshot : null;
}

async function createAudioInputDeviceSnapshot(): Promise<
	MicrophoneAudioInputDeviceSnapshot[] | null
> {
	if (typeof navigator.mediaDevices?.enumerateDevices !== "function") {
		return null;
	}

	const devices = await navigator.mediaDevices.enumerateDevices();
	const audioInputs = devices
		.filter((device) => device.kind === "audioinput")
		.map((device) => ({
			deviceId: device.deviceId,
			...(device.groupId ? { groupId: device.groupId } : {}),
			label: device.label,
		}));

	return audioInputs.length > 0 ? audioInputs : null;
}

export function useScreenRecorder(): UseScreenRecorderReturn {
	const t = useScopedT("launch");
	const describeError = useCallback(
		(error: unknown) =>
			getErrorMessage(error, t("errors.unexpected", "An unexpected error occurred")),
		[t],
	);
	const [recording, setRecording] = useState(false);
	const [paused, setPaused] = useState(false);
	const [starting, setStarting] = useState(false);
	const [finalizing, setFinalizingState] = useState(false);
	const finalizingRef = useRef(false);
	// Notify main synchronously, before cursor capture stops. An early quit
	// could otherwise strand the last chunks or interrupt a native audio mux.
	const setFinalizing = useCallback((active: boolean, success = true) => {
		if (finalizingRef.current === active) return;
		finalizingRef.current = active;
		setFinalizingState(active);
		window.electronAPI?.setRecordingFinalizing?.(active, success);
	}, []);
	const [countdownActive, setCountdownActive] = useState(false);
	const [isMacOS, setIsMacOS] = useState(false);
	const [microphoneEnabled, setMicrophoneEnabled] = useState(false);
	const [microphoneVoiceProcessing, setVoiceProcessing] = useState(true);
	const [canChangeVoiceProcessing, setCanChangeVoiceProcessing] = useState(true);
	const [microphoneDeviceId, setMicrophoneDeviceId] = useState<string | undefined>(undefined);
	const [systemAudioEnabled, setSystemAudioEnabled] = useState(false);
	const [countdownDelay, setCountdownDelayState] = useState(3);
	/**
	 * A region the user drew for this recording, in desktop coordinates. Kept in a
	 * ref as well because the recorder reads it from a callback that must not be
	 * re-created on every render.
	 */
	const [captureRegion, setCaptureRegion] = useState<{
		x: number;
		y: number;
		width: number;
		height: number;
	} | null>(null);
	const captureRegionRef = useRef(captureRegion);
	captureRegionRef.current = captureRegion;
	/** Opens the region overlay and remembers the rectangle it returns. */
	const selectCaptureRegion = useCallback(async (displayId?: string) => {
		const result = await window.electronAPI?.selectRecordingRegion?.(displayId);
		if (!result?.success || !result.region) {
			return null;
		}

		setCaptureRegion(result.region);
		return result.region;
	}, []);
	const clearCaptureRegion = useCallback(() => setCaptureRegion(null), []);
	const mediaRecorder = useRef<MediaRecorder | null>(null);
	const removeBrowserVideoEndedListener = useRef<(() => void) | null>(null);
	const releaseCaptureProbe = useRef<(() => void) | undefined>(undefined);
	const capturedBytes = useRef(0);
	const availableCaptureBytes = useRef<number | null>(null);
	const stream = useRef<MediaStream | null>(null);
	const screenStream = useRef<MediaStream | null>(null);
	const microphoneStream = useRef<MediaStream | null>(null);
	const mixingContext = useRef<AudioContext | null>(null);
	const discardBrowserCapture = useRef<(() => Promise<void>) | null>(null);
	const startTime = useRef<number>(0);
	const recordingSessionTimestamp = useRef<number | null>(null);
	const nativeScreenRecording = useRef(false);
	const nativeWindowsRecording = useRef(false);
	const nativeWarmStartActive = useRef(false);
	const pendingNativeCleanupPath = useRef<string | null>(null);
	const recordingStartGeneration = useRef(0);
	const nativeStopRequestInFlight = useRef(false);
	const startInFlight = useRef(false);
	const hasPromptedForReselect = useRef(false);
	const hasShownNativeWindowsFallbackToast = useRef(false);
	const countdownDelayLoaded = useRef(false);
	const recordingPrefsLoaded = useRef(false);
	const accumulatedPausedDurationMs = useRef(0);
	const pauseStartedAtMs = useRef<number | null>(null);
	const micFallbackRecorder = useRef<MediaRecorder | null>(null);
	const micFallbackChunks = useRef<Blob[]>([]);
	const micFallbackStartDelayMs = useRef<number | null>(null);
	const micFallbackTrackSettings = useRef<MicrophoneTrackSettingsSnapshot | null>(null);
	const micFallbackRequestedConstraints = useRef<MediaStreamConstraints | null>(null);
	const micFallbackAudioInputDevices = useRef<MicrophoneAudioInputDeviceSnapshot[] | null>(null);
	const micFallbackRecorderMetadata = useRef<MicrophoneFallbackRecorderMetadata | null>(null);
	const micFallbackChunkEvents = useRef<MicrophoneFallbackChunkEvent[]>([]);
	const micFallbackRecorderStartedAt = useRef<number | null>(null);
	const micFallbackPauseStartedAt = useRef<number | null>(null);
	const micFallbackPausedDurationMs = useRef(0);
	const micFallbackPauseIntervals = useRef<MicrophoneFallbackPauseInterval[]>([]);
	const browserMicrophoneProfile = useRef<BrowserMicrophoneProfile>(
		DEFAULT_BROWSER_MICROPHONE_PROFILE,
	);
	const requestedBrowserMicrophoneProfile = useRef<string | null>(null);
	const hideEditorOverlayCursorByDefault = useRef(false);

	const notifyRecordingFinalizationFailure = useCallback(
		async (message: string) => {
			setFinalizing(false, false);
			toast.error(message, { duration: 10000 });
		},
		[setFinalizing],
	);

	const logNativeCaptureDiagnostics = useCallback(async (context: string) => {
		if (typeof window.electronAPI?.getLastNativeCaptureDiagnostics !== "function") {
			return;
		}

		try {
			const result = await window.electronAPI.getLastNativeCaptureDiagnostics();
			if (result.success && result.diagnostics) {
				console.warn(`[NativeCaptureDiagnostics:${context}]`, result.diagnostics);
			}
		} catch (error) {
			console.warn("Failed to load native capture diagnostics:", error);
		}
	}, []);

	const buildNativeCaptureFailureMessage = useCallback(
		async (context: string, fallbackMessage: string) => {
			if (typeof window.electronAPI?.getLastNativeCaptureDiagnostics !== "function") {
				return fallbackMessage;
			}

			try {
				const result = await window.electronAPI.getLastNativeCaptureDiagnostics();
				const diagnostics = result.success ? (result.diagnostics ?? null) : null;
				if (!diagnostics) {
					return fallbackMessage;
				}

				console.warn(`[NativeCaptureDiagnostics:${context}]`, diagnostics);

				const details: string[] = [];
				if (diagnostics.error) {
					details.push(diagnostics.error);
				}
				if (diagnostics.outputPath && (diagnostics.fileSizeBytes ?? 0) > 0) {
					details.push(
						t("recording.savedFile", "Saved file: {{path}}", {
							path: diagnostics.outputPath,
						}),
					);
				}

				return details.length > 0
					? `${fallbackMessage} ${details.join(". ")}`
					: fallbackMessage;
			} catch (error) {
				console.warn("Failed to load native capture diagnostics:", error);
				return fallbackMessage;
			}
		},
		[t],
	);

	const resetRecordingClock = useCallback((startedAt: number) => {
		startTime.current = startedAt;
		accumulatedPausedDurationMs.current = 0;
		pauseStartedAtMs.current = null;
	}, []);

	const markRecordingPaused = useCallback((pausedAt: number) => {
		if (pauseStartedAtMs.current === null) {
			pauseStartedAtMs.current = pausedAt;
		}
	}, []);

	const markRecordingResumed = useCallback((resumedAt: number) => {
		if (pauseStartedAtMs.current === null) {
			return;
		}

		const pauseStart = pauseStartedAtMs.current;
		const pauseDurationMs = Math.max(0, resumedAt - pauseStart);
		accumulatedPausedDurationMs.current += pauseDurationMs;
		pauseStartedAtMs.current = null;
	}, []);

	const getRecordingDurationMs = useCallback((endedAt: number) => {
		return getEffectiveRecordingDurationMs({
			startTimeMs: startTime.current,
			endTimeMs: endedAt,
			accumulatedPausedDurationMs: accumulatedPausedDurationMs.current,
			pauseStartedAtMs: pauseStartedAtMs.current,
		});
	}, []);

	const getMicFallbackRecordedElapsedMs = useCallback((now = performance.now()) => {
		const startedAt = micFallbackRecorderStartedAt.current;
		if (startedAt === null) {
			return 0;
		}

		const currentPauseDurationMs =
			micFallbackPauseStartedAt.current === null
				? 0
				: Math.max(0, now - micFallbackPauseStartedAt.current);
		return Math.max(
			0,
			Math.round(
				now - startedAt - micFallbackPausedDurationMs.current - currentPauseDurationMs,
			),
		);
	}, []);

	const resetMicFallbackTimingDiagnostics = useCallback(() => {
		micFallbackChunkEvents.current = [];
		micFallbackRecorderStartedAt.current = null;
		micFallbackPauseStartedAt.current = null;
		micFallbackPausedDurationMs.current = 0;
		micFallbackPauseIntervals.current = [];
	}, []);

	const preparePermissions = useCallback(
		async (options: { startup?: boolean } = {}) => {
			const platform = await window.electronAPI.getPlatform();
			if (platform !== "darwin") {
				return true;
			}

			const screenPermission = await window.electronAPI.getScreenRecordingPermissionStatus();
			if (!screenPermission.success || screenPermission.status !== "granted") {
				await window.electronAPI.openScreenRecordingPreferences();
				alert(
					options.startup
						? t(
								"permissions.screenRecordingNeeded",
								"Recordly needs Screen Recording permission before you start. System Settings has been opened. After enabling it, quit and reopen Recordly.",
							)
						: t(
								"permissions.screenRecordingMissing",
								"Screen Recording permission is still missing. System Settings has been opened again. Enable it, then quit and reopen Recordly before recording.",
							),
				);
				return false;
			}

			const accessibilityPermission =
				await window.electronAPI.getAccessibilityPermissionStatus();
			if (!accessibilityPermission.success) {
				return false;
			}

			if (accessibilityPermission.trusted) {
				return true;
			}

			const requestedAccessibility =
				await window.electronAPI.requestAccessibilityPermission();
			if (requestedAccessibility.success && requestedAccessibility.trusted) {
				return true;
			}

			await window.electronAPI.openAccessibilityPreferences();
			alert(
				options.startup
					? t(
							"permissions.accessibilityNeeded",
							"Recordly also needs Accessibility permission for cursor tracking. System Settings has been opened. After enabling it, quit and reopen Recordly.",
						)
					: t(
							"permissions.accessibilityMissing",
							"Accessibility permission is still missing. System Settings has been opened again. Enable it, then quit and reopen Recordly before recording.",
						),
			);

			return false;
		},
		[t],
	);

	const selectMimeType = useCallback(() => {
		return selectRecordingMimeType();
	}, []);

	const computeBitrate = (width: number, height: number) => {
		const pixels = width * height;
		const highFrameRateBoost =
			TARGET_FRAME_RATE >= HIGH_FRAME_RATE_THRESHOLD ? HIGH_FRAME_RATE_BOOST : 1;

		if (pixels >= FOUR_K_PIXELS) {
			return Math.round(BITRATE_4K * highFrameRateBoost);
		}

		if (pixels >= QHD_PIXELS) {
			return Math.round(BITRATE_QHD * highFrameRateBoost);
		}

		return Math.round(BITRATE_BASE * highFrameRateBoost);
	};

	const cleanupCapturedMedia = useCallback(() => {
		releaseCaptureProbe.current?.();
		releaseCaptureProbe.current = undefined;
		removeBrowserVideoEndedListener.current?.();
		removeBrowserVideoEndedListener.current = null;

		if (stream.current) {
			stream.current.getTracks().forEach((track) => track.stop());
			stream.current = null;
		}

		if (screenStream.current) {
			screenStream.current.getTracks().forEach((track) => track.stop());
			screenStream.current = null;
		}

		if (microphoneStream.current) {
			microphoneStream.current.getTracks().forEach((track) => track.stop());
			microphoneStream.current = null;
		}

		if (mixingContext.current) {
			mixingContext.current.close().catch(() => undefined);
			mixingContext.current = null;
		}

		if (micFallbackRecorder.current) {
			try {
				if (micFallbackRecorder.current.state !== "inactive") {
					micFallbackRecorder.current.stop();
				}
				micFallbackRecorder.current.stream?.getTracks().forEach((track) => track.stop());
			} catch {
				/* ignore */
			}
			micFallbackRecorder.current = null;
			micFallbackChunks.current = [];
			micFallbackTrackSettings.current = null;
			micFallbackRequestedConstraints.current = null;
			micFallbackAudioInputDevices.current = null;
			micFallbackRecorderMetadata.current = null;
			resetMicFallbackTimingDiagnostics();
		}
	}, [resetMicFallbackTimingDiagnostics]);

	const appendMicFallbackChunk = useCallback(
		(event: BlobEvent) => {
			if (event.data.size <= 0) {
				return;
			}

			micFallbackChunks.current.push(event.data);
			const startedAt = micFallbackRecorderStartedAt.current;
			if (startedAt === null) {
				return;
			}

			const now = performance.now();
			const elapsedMs = Math.max(0, Math.round(now - startedAt));
			const recordedElapsedMs = getMicFallbackRecordedElapsedMs(now);
			const previous =
				micFallbackChunkEvents.current[micFallbackChunkEvents.current.length - 1];
			micFallbackChunkEvents.current.push({
				index: micFallbackChunkEvents.current.length,
				size: event.data.size,
				elapsedMs,
				deltaMs: previous ? Math.max(0, elapsedMs - previous.elapsedMs) : null,
				recordedElapsedMs,
				recordedDeltaMs: previous
					? Math.max(0, recordedElapsedMs - previous.recordedElapsedMs)
					: null,
			});
		},
		[getMicFallbackRecordedElapsedMs],
	);

	const resolveBrowserCaptureSource = useCallback(async (source: ProcessedDesktopSource) => {
		if (!source?.id?.startsWith("screen:")) {
			return source;
		}

		// Linux/Wayland portal sentinel: do NOT call getSources here, because
		// on Wayland that triggers an additional xdg-desktop-portal dialog.
		// The sentinel is handled later by routing through getDisplayMedia,
		// which lets the portal pick the source in a single dialog.
		if (source.id === "screen:linux-portal") {
			return source;
		}

		try {
			const liveSources = await window.electronAPI.getSources({
				types: ["screen"],
				thumbnailSize: { width: 1, height: 1 },
				fetchWindowIcons: false,
			});

			const displayId = String(source.display_id ?? "").trim();
			const exactMatch = liveSources.find(
				(candidate) =>
					candidate.id === source.id &&
					(!displayId ||
						!candidate.display_id ||
						String(candidate.display_id) === displayId),
			);
			if (exactMatch) {
				return {
					...source,
					id: exactMatch.id,
					name: exactMatch.name ?? source.name,
					display_id: exactMatch.display_id ?? source.display_id,
				};
			}

			// Missing IDs are common after a display disconnect. Never treat
			// two empty display IDs as proof that this is the chosen screen.
			const matches = displayId
				? liveSources.filter(
						(candidate) => String(candidate.display_id ?? "") === displayId,
					)
				: [];
			if (matches.length === 1) {
				const displayMatch = matches[0];
				return {
					...source,
					id: displayMatch.id,
					name: displayMatch.name ?? source.name,
					display_id: displayMatch.display_id ?? source.display_id,
				};
			}
			return null;
		} catch (error) {
			console.warn("Failed to resolve browser capture source:", error);
		}

		return source;
	}, []);

	const splitMinutes = useRef(0);
	const saveRecordingParts = useCallback(
		async (file: string) => {
			if (!splitMinutes.current) return;
			try {
				const result = await window.electronAPI.splitSavedRecording(
					file,
					splitMinutes.current,
				);
				if (!result.success) throw new Error("Could not create segments");
				if (result.count)
					toast.success(
						t(
							"recording.partsSaved",
							"Saved {{count}} parts in the recordings folder.",
							{ count: result.count },
						),
					);
			} catch {
				toast.warning(
					t(
						"recording.partsFailed",
						"The original recording is safe. Could not create separate parts.",
					),
				);
			}
		},
		[t],
	);
	const finalizeRecordingSession = useCallback(async (videoPath: string) => {
		const start = performance.now();
		console.log("[PERF:RENDERER] Finalize Session & Switch to Editor: STARTED");
		const shouldHideOverlayCursor = hideEditorOverlayCursorByDefault.current;
		try {
			await window.electronAPI.setCurrentVideoPath(videoPath, {
				hideOverlayCursorByDefault: shouldHideOverlayCursor,
			});
		} catch (error) {
			console.error("Failed to persist recording session metadata:", error);

			try {
				await window.electronAPI.setCurrentVideoPath(videoPath, {
					hideOverlayCursorByDefault: shouldHideOverlayCursor,
				});
			} catch (fallbackError) {
				console.error("Failed to persist fallback video path:", fallbackError);
				throw fallbackError;
			}
		}

		await window.electronAPI.switchToEditor();
		console.log(
			`[PERF:RENDERER] Finalize Session & Switch to Editor: COMPLETED in ${(performance.now() - start).toFixed(2)}ms`,
		);
	}, []);

	const closeMicFallbackPauseInterval = useCallback((now = performance.now()) => {
		const pauseStartedAt = micFallbackPauseStartedAt.current;
		if (pauseStartedAt === null) {
			return;
		}

		const durationMs = Math.max(0, Math.round(now - pauseStartedAt));
		micFallbackPausedDurationMs.current += durationMs;
		const startedAt = micFallbackRecorderStartedAt.current ?? now;
		const lastInterval =
			micFallbackPauseIntervals.current[micFallbackPauseIntervals.current.length - 1];
		if (lastInterval && lastInterval.endElapsedMs === undefined) {
			lastInterval.endElapsedMs = Math.max(
				lastInterval.startElapsedMs,
				Math.round(now - startedAt),
			);
			lastInterval.durationMs = durationMs;
		}
		micFallbackPauseStartedAt.current = null;
	}, []);

	const stopMicFallbackRecorder = useCallback((): Promise<Blob | null> => {
		return new Promise((resolve) => {
			const recorder = micFallbackRecorder.current;
			if (!recorder || recorder.state === "inactive") {
				micFallbackRecorder.current = null;
				resolve(null);
				return;
			}
			closeMicFallbackPauseInterval();
			recorder.ondataavailable = appendMicFallbackChunk;
			recorder.onstop = () => {
				const blob =
					micFallbackChunks.current.length > 0
						? new Blob(micFallbackChunks.current, { type: recorder.mimeType })
						: null;
				micFallbackChunks.current = [];
				recorder.stream.getTracks().forEach((track) => track.stop());
				micFallbackRecorder.current = null;
				micFallbackRecorderStartedAt.current = null;
				resolve(blob);
			};
			recorder.stop();
		});
	}, [appendMicFallbackChunk, closeMicFallbackPauseInterval]);

	const pauseMicFallbackRecorder = useCallback(() => {
		const recorder = micFallbackRecorder.current;
		if (recorder?.state !== "recording") {
			return;
		}

		try {
			recorder.requestData();
		} catch (error) {
			console.warn("Failed to flush microphone fallback chunk before pause:", error);
		}

		recorder.pause();
		const now = performance.now();
		const startedAt = micFallbackRecorderStartedAt.current ?? now;
		micFallbackPauseStartedAt.current = now;
		micFallbackPauseIntervals.current.push({
			startElapsedMs: Math.max(0, Math.round(now - startedAt)),
		});
	}, []);

	const resumeMicFallbackRecorder = useCallback(() => {
		const recorder = micFallbackRecorder.current;
		if (recorder?.state !== "paused") {
			return;
		}

		closeMicFallbackPauseInterval();
		recorder.resume();
	}, [closeMicFallbackPauseInterval]);

	const storeMicrophoneSidecar = useCallback(
		async (
			micFallbackBlobPromise: Promise<Blob | null> | null | undefined,
			finalPath: string,
			startDelayMs?: number | null,
			mediaTrackSettings?: MicrophoneTrackSettingsSnapshot | null,
		) => {
			const micFallbackBlob = await micFallbackBlobPromise;
			if (!micFallbackBlob) {
				micFallbackStartDelayMs.current = null;
				micFallbackTrackSettings.current = null;
				micFallbackRequestedConstraints.current = null;
				micFallbackAudioInputDevices.current = null;
				micFallbackRecorderMetadata.current = null;
				resetMicFallbackTimingDiagnostics();
				return;
			}

			try {
				const arrayBuffer = await micFallbackBlob.arrayBuffer();
				const effectiveStartDelayMs = startDelayMs ?? micFallbackStartDelayMs.current;
				const effectiveTrackSettings =
					mediaTrackSettings ?? micFallbackTrackSettings.current;
				const sidecarOptions: MicrophoneSidecarOptions = {
					...(Number.isFinite(effectiveStartDelayMs) && (effectiveStartDelayMs ?? 0) >= 0
						? { startDelayMs: effectiveStartDelayMs ?? 0 }
						: {}),
					browserMicrophoneProfile: browserMicrophoneProfile.current,
					...(requestedBrowserMicrophoneProfile.current
						? {
								requestedBrowserMicrophoneProfile:
									requestedBrowserMicrophoneProfile.current,
							}
						: {}),
					...(micFallbackRequestedConstraints.current
						? { requestedConstraints: micFallbackRequestedConstraints.current }
						: {}),
					...(effectiveTrackSettings
						? { mediaTrackSettings: effectiveTrackSettings }
						: {}),
					...(micFallbackAudioInputDevices.current
						? { audioInputDevices: micFallbackAudioInputDevices.current }
						: {}),
					...(micFallbackRecorderMetadata.current
						? { mediaRecorder: micFallbackRecorderMetadata.current }
						: {}),
					...(micFallbackChunkEvents.current.length > 0
						? { chunkEvents: [...micFallbackChunkEvents.current] }
						: {}),
					...(micFallbackPauseIntervals.current.length > 0
						? {
								pauseIntervals: micFallbackPauseIntervals.current.map(
									(interval) => ({ ...interval }),
								),
							}
						: {}),
				};
				const result = await window.electronAPI.storeMicrophoneSidecar(
					arrayBuffer,
					finalPath,
					sidecarOptions,
				);
				if (!result.success) {
					const errorMessage =
						result.error ||
						t(
							"recording.micFallbackSaveFailed",
							"Failed to save the fallback microphone audio track",
						);
					console.warn("Failed to store microphone sidecar:", errorMessage);
					toast.error(
						t(
							"recording.micFallbackSaveFailedWithDetail",
							"{{error}}. Recording was saved without the fallback microphone track.",
							{ error: errorMessage },
						),
						{ id: MICROPHONE_SIDECAR_ERROR_TOAST_ID, duration: 10000 },
					);
				}
				return result.success;
			} catch (error) {
				console.warn("Failed to store microphone sidecar:", error);
				toast.error(
					t(
						"recording.micFallbackSaveFailedWithDetail",
						"{{error}}. Recording was saved without the fallback microphone track.",
						{ error: describeError(error) },
					),
					{ id: MICROPHONE_SIDECAR_ERROR_TOAST_ID, duration: 10000 },
				);
				return false;
			} finally {
				micFallbackStartDelayMs.current = null;
				micFallbackTrackSettings.current = null;
				micFallbackRequestedConstraints.current = null;
				micFallbackAudioInputDevices.current = null;
				micFallbackRecorderMetadata.current = null;
				resetMicFallbackTimingDiagnostics();
			}
		},
		[describeError, resetMicFallbackTimingDiagnostics, t],
	);

	const recoverNativeRecordingSession = useCallback(
		async (
			micFallbackBlobPromise?: Promise<Blob | null> | null,
			startDelayMs?: number | null,
		) => {
			if (typeof window.electronAPI?.recoverNativeScreenRecording !== "function") {
				return null;
			}

			const result = await window.electronAPI.recoverNativeScreenRecording();
			if (!result.success || !result.path) {
				return null;
			}

			const resolvedMicFallbackBlobPromise =
				micFallbackBlobPromise ?? stopMicFallbackRecorder();
			const audioSaved = await storeMicrophoneSidecar(
				resolvedMicFallbackBlobPromise,
				result.path,
				startDelayMs,
			);
			await finalizeRecordingSession(result.path);
			if (audioSaved !== false) await saveRecordingParts(result.path);
			setFinalizing(false, audioSaved !== false);

			if (typeof window.electronAPI?.hudOverlayClose === "function") {
				window.electronAPI.hudOverlayClose();
			}

			return result.path;
		},
		[
			finalizeRecordingSession,
			saveRecordingParts,
			setFinalizing,
			stopMicFallbackRecorder,
			storeMicrophoneSidecar,
		],
	);

	const prepareRecordingStart = useCallback(async () => {
		const platform = await window.electronAPI.getPlatform();
		hideEditorOverlayCursorByDefault.current = false;
		const existingSource = await window.electronAPI.getSelectedSource();
		const selectedSource =
			existingSource ?? (platform === "linux" ? LINUX_PORTAL_SOURCE : null);
		if (!selectedSource) {
			alert(t("permissions.selectSource", "Please select a source to record"));
			return null;
		}

		if (!existingSource && selectedSource.id === "screen:linux-portal") {
			try {
				await window.electronAPI.selectSource(selectedSource);
			} catch (err) {
				console.warn("Failed to persist Linux portal sentinel source:", err);
			}
		}

		const permissionsReady = await preparePermissions();
		if (!permissionsReady) {
			return null;
		}

		recordingSessionTimestamp.current = Date.now();
		resetRecordingClock(recordingSessionTimestamp.current);

		const useNativeMacScreenCapture =
			platform === "darwin" &&
			(selectedSource.id?.startsWith("screen:") ||
				selectedSource.id?.startsWith("window:")) &&
			typeof window.electronAPI.startNativeScreenRecording === "function";

		let useNativeWindowsCapture = false;
		if (
			platform === "win32" &&
			shouldUseNativeWindowsCaptureForSource(selectedSource) &&
			typeof window.electronAPI.isNativeWindowsCaptureAvailable === "function"
		) {
			try {
				const nativeWindowsResult =
					await window.electronAPI.isNativeWindowsCaptureAvailable();
				useNativeWindowsCapture = nativeWindowsResult.available;
				if (!useNativeWindowsCapture && !hasShownNativeWindowsFallbackToast.current) {
					void logNativeCaptureDiagnostics("is-native-windows-capture-available");
					hasShownNativeWindowsFallbackToast.current = true;
					toast.info(
						t(
							"recording.nativeWindowsCaptureUnavailable",
							"Native Windows capture is unavailable. Falling back to browser capture.",
						),
					);
				}
			} catch {
				useNativeWindowsCapture = false;
				if (!hasShownNativeWindowsFallbackToast.current) {
					hasShownNativeWindowsFallbackToast.current = true;
					toast.info(
						t(
							"recording.nativeWindowsCaptureCheckFailed",
							"Unable to check native Windows capture. Falling back to browser capture.",
						),
					);
				}
			}
		}

		let micLabel: string | undefined;
		if ((useNativeMacScreenCapture || useNativeWindowsCapture) && microphoneEnabled) {
			try {
				const devices = await navigator.mediaDevices.enumerateDevices();
				const mic = devices.find(
					(d) => d.deviceId === microphoneDeviceId && d.kind === "audioinput",
				);
				micLabel = mic?.label || undefined;
			} catch {
				// Fall through - native process will use the default mic.
			}
		}

		return {
			platform,
			selectedSource,
			useNativeMacScreenCapture,
			useNativeWindowsCapture,
			micLabel,
		};
	}, [
		logNativeCaptureDiagnostics,
		microphoneDeviceId,
		microphoneEnabled,
		preparePermissions,
		resetRecordingClock,
		t,
	]);

	const discardActiveNativeCapture = useCallback(async () => {
		const pendingPath = pendingNativeCleanupPath.current;
		if (pendingPath) {
			try {
				const deletion = await window.electronAPI.deleteRecordingFile(pendingPath);
				if (!deletion.success) throw new Error(deletion.error);
				pendingNativeCleanupPath.current = null;
			} catch (error) {
				console.warn("Failed to delete pending native capture file:", error);
			}
		}

		if (!nativeScreenRecording.current) {
			return pendingNativeCleanupPath.current === null;
		}
		if (nativeStopRequestInFlight.current) {
			return false;
		}

		nativeStopRequestInFlight.current = true;
		let result: DiscardNativeCaptureResult;
		try {
			result = await stopAndDiscardNativeCapture({
				stopNativeScreenRecording: () => window.electronAPI.stopNativeScreenRecording(),
				deleteRecordingFile: (path) => window.electronAPI.deleteRecordingFile(path),
			});
		} finally {
			nativeStopRequestInFlight.current = false;
		}

		if (result.stopSucceeded) {
			nativeScreenRecording.current = false;
			nativeWindowsRecording.current = false;
			nativeWarmStartActive.current = false;
		}

		if (!result.deleteSucceeded && result.path) {
			pendingNativeCleanupPath.current = result.path;
		}

		if (!result.stopSucceeded || !result.deleteSucceeded) {
			console.warn("Failed to fully discard native capture:", result.error);
			return false;
		}

		return pendingNativeCleanupPath.current === null;
	}, []);

	const cancelNativeCapture = useCallback(async () => {
		if (finalizingRef.current) return;
		setFinalizing(true);
		setRecording(false);
		let success = false;
		try {
			const [capture, microphone] = await Promise.allSettled([
				discardActiveNativeCapture(),
				stopMicFallbackRecorder(),
			]);
			cleanupCapturedMedia();
			// A failed stop may leave the native recorder running. Keep the tray
			// indicator and stop control available until the user can retry it.
			if (nativeScreenRecording.current) setRecording(true);
			else await window.electronAPI.setRecordingState(false);
			success =
				capture.status === "fulfilled" &&
				capture.value &&
				microphone.status === "fulfilled";
		} catch (error) {
			console.warn("Could not finish cancelling recording", error);
		} finally {
			setFinalizing(false, success);
			if (!success)
				toast.error(
					t(
						"recording.discardFailed",
						"Could not remove the canceled recording. Check the recordings folder.",
					),
				);
		}
	}, [
		cleanupCapturedMedia,
		discardActiveNativeCapture,
		setFinalizing,
		stopMicFallbackRecorder,
		t,
	]);

	// Locale changes must not restart the lifecycle effect and tear down a take.
	const cancelNativeRef = useRef(cancelNativeCapture);
	useEffect(() => {
		cancelNativeRef.current = cancelNativeCapture;
	}, [cancelNativeCapture]);

	const stopRecording = useRef(() => {
		if (finalizingRef.current) return;
		recordingStartGeneration.current += 1;
		setPaused(false);
		if (nativeScreenRecording.current && nativeWarmStartActive.current) {
			void cancelNativeRef.current();
			return;
		}
		if (nativeScreenRecording.current) {
			if (nativeStopRequestInFlight.current) {
				return;
			}
			nativeStopRequestInFlight.current = true;
			setRecording(false);
			setFinalizing(true);

			void (async () => {
				const stopStart = performance.now();
				console.log("[PERF:RENDERER] Total Stop Sequence: STARTED");

				const fallbackStartDelayMs = micFallbackStartDelayMs.current;
				const fallbackTrackSettings = micFallbackTrackSettings.current;
				const stoppedAtMs = Date.now();
				markRecordingResumed(stoppedAtMs);
				const expectedDurationMs = getRecordingDurationMs(stoppedAtMs);
				const micFallbackBlobPromise = stopMicFallbackRecorder();
				const isNativeWindows = nativeWindowsRecording.current;

				const ipcStopStart = performance.now();
				console.log("[PERF:RENDERER] IPC: stopNativeScreenRecording: STARTED");
				let result: NativeCaptureStopResult;
				try {
					result = await window.electronAPI.stopNativeScreenRecording();
				} catch (error) {
					result = { success: false, error: describeError(error) };
				}
				nativeStopRequestInFlight.current = false;
				console.log(
					`[PERF:RENDERER] IPC: stopNativeScreenRecording: COMPLETED in ${(performance.now() - ipcStopStart).toFixed(2)}ms`,
				);
				if (result.success) {
					nativeScreenRecording.current = false;
					nativeWindowsRecording.current = false;
					nativeWarmStartActive.current = false;
				}

				try {
					await window.electronAPI?.setRecordingState(false);
				} catch (stateError) {
					console.warn("Failed to reset main-process recording state:", stateError);
				}

				if (!result.success || !result.path) {
					console.error(
						"Failed to stop native screen recording:",
						result.error ?? result.message,
					);
					void logNativeCaptureDiagnostics("stop-native-screen-recording");
					try {
						const recoveredPath = await recoverNativeRecordingSession(
							micFallbackBlobPromise,
							fallbackStartDelayMs,
						);
						if (recoveredPath) {
							console.log(
								`[PERF:RENDERER] Total Stop Sequence (RECOVERED) in ${(performance.now() - stopStart).toFixed(2)}ms`,
							);
							return;
						}
					} catch (recoveryError) {
						console.error("Failed to recover native screen recording:", recoveryError);
					}

					const failureMessage = await buildNativeCaptureFailureMessage(
						"stop-native-screen-recording",
						isMacOS
							? t(
									"recording.finishMacFailed",
									"Failed to finish the macOS recording, so the editor was not opened.",
								)
							: t(
									"recording.finishFailed",
									"Failed to finish the recording, so the editor was not opened.",
								),
					);
					await notifyRecordingFinalizationFailure(failureMessage);
					return;
				}

				const finalPath = result.path;

				// 1. Finalize the session and switch to editor immediately (Optimistic UI)
				let editorOpened = false;
				try {
					await finalizeRecordingSession(finalPath);
					editorOpened = true;
				} catch (error) {
					// Do not skip persistent sidecars just because the editor failed to open.
					console.error("Could not open saved recording:", error);
				}

				// 2. Perform background finalization (muxing, sidecars)
				// We don't await this to keep the UI responsive
				void (async () => {
					let complete = false;
					try {
						// Microphone sidecars and Windows muxing are independent. Run them
						// concurrently so the editor can keep playing the main video.
						const microphoneReadyPromise = storeMicrophoneSidecar(
							micFallbackBlobPromise,
							finalPath,
							fallbackStartDelayMs,
							fallbackTrackSettings,
						);
						const muxReadyPromise = isNativeWindows
							? window.electronAPI.muxNativeWindowsRecording(expectedDurationMs)
							: Promise.resolve(null);
						const [microphoneResult, muxResult] = await Promise.allSettled([
							microphoneReadyPromise,
							muxReadyPromise,
						]);
						for (const [taskName, result] of [
							["microphone sidecar", microphoneResult],
							["Windows mux", muxResult],
						] as const) {
							if (result.status === "rejected") {
								console.error(
									`[useScreenRecorder] ${taskName} finalization failed:`,
									result.reason,
								);
							}
						}

						console.log(
							"[useScreenRecorder] Emitting setCurrentRecordingSession with:",
							{ finalPath },
						);

						// Update the session state to notify the editor that all background assets (mic, etc.) are now ready.
						// This broadcasts a 'recording-session-changed' event that the open editor listens to for re-scanning assets.
						await window.electronAPI.setCurrentRecordingSession({
							videoPath: finalPath,
							hideOverlayCursorByDefault: hideEditorOverlayCursorByDefault.current,
						});
						complete =
							editorOpened &&
							microphoneResult.status === "fulfilled" &&
							microphoneResult.value !== false &&
							muxResult.status === "fulfilled" &&
							(!isNativeWindows || muxResult.value?.success === true);
						if (complete) await saveRecordingParts(finalPath);

						console.log(
							`[PERF:RENDERER] Background Stop Sequence: COMPLETED in ${(performance.now() - stopStart).toFixed(2)}ms`,
						);
					} catch (bgError) {
						console.error("Error in background finalization:", bgError);
					} finally {
						setFinalizing(false, complete);
						if (!complete)
							toast.error(
								t(
									"recording.backgroundIncomplete",
									"Video saved. Check the recording and audio before closing the app.",
								),
							);
						// After all background tasks are done (mic sidecars, muxing),
						// we can safely close the HUD window to release hardware and resources.
						if (complete && typeof window.electronAPI?.hudOverlayClose === "function") {
							console.log(
								"[useScreenRecorder] All background tasks finished, closing HUD",
							);
							window.electronAPI.hudOverlayClose();
						}
					}
				})();
			})();
			return;
		}

		const recorder = mediaRecorder.current;
		const recorderState = recorder?.state;
		if (recorder && (recorderState === "recording" || recorderState === "paused")) {
			if (recorderState === "paused") {
				try {
					recorder.resume();
					markRecordingResumed(Date.now());
				} catch (error) {
					console.warn("Failed to resume recorder before stopping:", error);
				}
			}
			try {
				recorder.requestData();
			} catch (error) {
				console.warn("Failed to flush recorder before stopping:", error);
			}
			recorder.stop();
			setRecording(false);
			setFinalizing(true);
		}
	});

	useEffect(() => {
		if (
			!recording ||
			paused ||
			finalizing ||
			(!nativeScreenRecording.current && !mediaRecorder.current)
		)
			return;
		const generation = recordingStartGeneration.current;
		return monitorCaptureSpace(
			() => (nativeScreenRecording.current ? null : capturedBytes.current),
			(availableBytes) => {
				if (generation !== recordingStartGeneration.current) return;
				toast.warning(
					t(
						"recording.lowSpace",
						"Only {{size}} free. Stop soon to leave room for saving.",
						{
							size: formatBytesForMessage(availableBytes),
						},
					),
					{ id: "recording-space", duration: 10000 },
				);
			},
			() => {
				if (generation !== recordingStartGeneration.current) return;
				toast.warning(
					t(
						"recording.spaceStop",
						"Stopping recording to reserve enough disk space to save.",
					),
					{ id: "recording-space", duration: 10000 },
				);
				stopRecording.current();
			},
			(bytes) => {
				if (generation === recordingStartGeneration.current)
					availableCaptureBytes.current = bytes;
			},
		);
	}, [recording, paused, finalizing, t]);

	useEffect(() => {
		void (async () => {
			const platform = await window.electronAPI.getPlatform();
			setIsMacOS(platform === "darwin");
		})();
	}, []);

	useEffect(() => {
		if (typeof window.electronAPI?.getRecordingAudioLabConfig !== "function") {
			return;
		}

		void (async () => {
			const result = await window.electronAPI.getRecordingAudioLabConfig();
			if (result.requestedBrowserMicrophoneProfile) {
				browserMicrophoneProfile.current = normalizeBrowserMicrophoneProfile(
					result.browserMicrophoneProfile,
				);
				setCanChangeVoiceProcessing(false);
			}
			requestedBrowserMicrophoneProfile.current =
				result.requestedBrowserMicrophoneProfile ?? null;
			console.info("Browser microphone profile:", browserMicrophoneProfile.current);
		})();
	}, []);

	useEffect(() => {
		if (countdownDelayLoaded.current) return;
		countdownDelayLoaded.current = true;

		void (async () => {
			const result = await window.electronAPI.getCountdownDelay();
			if (result.success && typeof result.delay === "number") {
				setCountdownDelayState(result.delay);
			}
		})();
	}, []);

	const setCountdownDelay = useCallback((delay: number) => {
		setCountdownDelayState(delay);
		void window.electronAPI.setCountdownDelay(delay);
	}, []);

	useEffect(() => {
		if (recordingPrefsLoaded.current) return;
		recordingPrefsLoaded.current = true;

		void (async () => {
			const result = await window.electronAPI.getRecordingPreferences();
			if (result.success) {
				setMicrophoneEnabled(result.microphoneEnabled);
				const processVoice = result.microphoneVoiceProcessing !== false;
				setVoiceProcessing(processVoice);
				if (!requestedBrowserMicrophoneProfile.current) {
					browserMicrophoneProfile.current = processVoice ? "processed" : "raw";
				}
				if (result.microphoneDeviceId) {
					setMicrophoneDeviceId(result.microphoneDeviceId);
				}
				setSystemAudioEnabled(result.systemAudioEnabled);
			}
		})();
	}, []);

	const persistMicrophoneEnabled = useCallback((enabled: boolean) => {
		setMicrophoneEnabled(enabled);
		void window.electronAPI.setRecordingPreferences({ microphoneEnabled: enabled });
	}, []);

	const persistMicrophoneDeviceId = useCallback((deviceId: string | undefined) => {
		setMicrophoneDeviceId(deviceId);
		void window.electronAPI.setRecordingPreferences({ microphoneDeviceId: deviceId });
	}, []);

	const persistMicrophoneVoiceProcessing = useCallback((enabled: boolean) => {
		if (requestedBrowserMicrophoneProfile.current) return;
		setVoiceProcessing(enabled);
		browserMicrophoneProfile.current = enabled ? "processed" : "raw";
		void window.electronAPI.setRecordingPreferences({ microphoneVoiceProcessing: enabled });
	}, []);

	const persistSystemAudioEnabled = useCallback((enabled: boolean) => {
		setSystemAudioEnabled(enabled);
		void window.electronAPI.setRecordingPreferences({ systemAudioEnabled: enabled });
	}, []);

	useEffect(() => {
		let cleanup: (() => void) | undefined;

		if (window.electronAPI?.onStopRecordingFromTray) {
			cleanup = window.electronAPI.onStopRecordingFromTray(() => {
				stopRecording.current();
			});
		}

		const removeRecordingStateListener = window.electronAPI?.onRecordingStateChanged?.(
			(state) => {
				setRecording(state.recording);
			},
		);

		const removeRecordingInterruptedListener = window.electronAPI?.onRecordingInterrupted?.(
			(state) => {
				if (finalizingRef.current) return;
				setFinalizing(true);
				void (async () => {
					recordingStartGeneration.current += 1;
					setRecording(false);
					nativeScreenRecording.current = false;
					nativeWindowsRecording.current = false;
					nativeWarmStartActive.current = false;
					cleanupCapturedMedia();
					await window.electronAPI.setRecordingState(false).catch((error) => {
						console.warn("Could not reset interrupted recording state", error);
					});

					if (state.reason !== "window-unavailable") {
						try {
							const recoveredPath = await recoverNativeRecordingSession();
							if (recoveredPath) {
								return;
							}
						} catch (recoveryError) {
							console.error(
								"Failed to recover interrupted native screen recording:",
								recoveryError,
							);
						}
					}

					setFinalizing(false, false);
					if (state.reason === "window-unavailable" && !hasPromptedForReselect.current) {
						hasPromptedForReselect.current = true;
						alert(state.message);
						await window.electronAPI.openSourceSelector();
					} else {
						console.error(state.message);
						toast.error(state.message);
					}
				})();
			},
		);

		return () => {
			recordingStartGeneration.current += 1;
			cleanup?.();
			removeRecordingStateListener?.();
			removeRecordingInterruptedListener?.();

			if (nativeScreenRecording.current) {
				if (nativeWarmStartActive.current) {
					void cancelNativeRef.current();
					return;
				} else if (!nativeStopRequestInFlight.current) {
					nativeStopRequestInFlight.current = true;
					void window.electronAPI
						.stopNativeScreenRecording()
						.then((result) => {
							if (result.success) {
								nativeScreenRecording.current = false;
								nativeWindowsRecording.current = false;
							}
						})
						.catch((error) => {
							console.warn("Failed to stop native capture during cleanup:", error);
						})
						.finally(() => {
							nativeStopRequestInFlight.current = false;
						});
				}
			} else if (pendingNativeCleanupPath.current) {
				void discardActiveNativeCapture();
			}

			const recorder = mediaRecorder.current;
			const recorderState = recorder?.state;
			if (recorder && (recorderState === "recording" || recorderState === "paused")) {
				recorder.stop();
			}

			cleanupCapturedMedia();
		};
	}, [
		cleanupCapturedMedia,
		discardActiveNativeCapture,
		recoverNativeRecordingSession,
		setFinalizing,
	]);

	const startRecording = async () => {
		if (
			finalizingRef.current ||
			startInFlight.current ||
			nativeStopRequestInFlight.current ||
			mediaRecorder.current
		) {
			return;
		}
		const startGeneration = recordingStartGeneration.current + 1;
		recordingStartGeneration.current = startGeneration;
		splitMinutes.current = loadRecordingLimits().splitMinutes;
		const startWasCancelled = () => recordingStartGeneration.current !== startGeneration;

		let hudSourceSelectionActive = false;
		const setHudSourceSelectionActive = (active: boolean) => {
			if (hudSourceSelectionActive === active) {
				return;
			}

			hudSourceSelectionActive = active;
			window.electronAPI?.hudOverlaySetSourceSelectionActive?.(active);
		};

		hasPromptedForReselect.current = false;
		startInFlight.current = true;
		setStarting(true);

		try {
			const preparedStart = await prepareRecordingStart();
			if (!preparedStart || startWasCancelled()) {
				cleanupCapturedMedia();
				return;
			}

			// A full disk used to be discovered when the recording stopped, after the
			// whole take had been written to a file that could not grow. Refusing up
			// front loses nothing.
			const diskSpace = await checkCaptureDiskSpace();
			if (startWasCancelled()) return;
			availableCaptureBytes.current = diskSpace.availableBytes ?? null;
			if (diskSpace.verdict === "insufficient" && diskSpace.availableBytes !== null) {
				const message = t(
					"recording.notEnoughSpace",
					"Only {{size}} free on this disk. Free some space and record again.",
					{ size: formatBytesForMessage(diskSpace.availableBytes) },
				);
				await notifyRecordingFinalizationFailure(message);
				cleanupCapturedMedia();
				return;
			}

			const { selectedSource, useNativeMacScreenCapture, useNativeWindowsCapture, micLabel } =
				preparedStart;
			const useNativeCapture = useNativeMacScreenCapture || useNativeWindowsCapture;
			const shouldWarmStartNativeCapture = useNativeCapture && countdownDelay > 0;
			if (countdownDelay > 0 && !shouldWarmStartNativeCapture) {
				setCountdownActive(true);
				try {
					const result = await window.electronAPI.startCountdown(countdownDelay);
					if (!result.success || result.cancelled || startWasCancelled()) {
						cleanupCapturedMedia();
						return;
					}
				} finally {
					setCountdownActive(false);
				}
				recordingSessionTimestamp.current = Date.now();
				resetRecordingClock(recordingSessionTimestamp.current);
			}

			let nativeWindowsCaptureStartFailed = false;

			if (useNativeCapture) {
				const nativeResult = await window.electronAPI.startNativeScreenRecording(
					selectedSource,
					{
						capturesSystemAudio: systemAudioEnabled,
						capturesMicrophone: microphoneEnabled,
						microphoneDeviceId,
						microphoneLabel: micLabel,
						// A drawn region crops the capture, so only that part is
						// recorded however the user moves between windows afterwards.
						captureRegion: captureRegionRef.current ?? undefined,
					},
				);
				if (nativeResult.success && startWasCancelled()) {
					nativeScreenRecording.current = true;
					nativeWindowsRecording.current = useNativeWindowsCapture;
					nativeWarmStartActive.current = shouldWarmStartNativeCapture;
					await cancelNativeCapture();
					return;
				}
				if (!nativeResult.success) {
					if (useNativeWindowsCapture) {
						nativeWindowsCaptureStartFailed = true;
						console.warn(
							"Native Windows capture failed, falling back to browser capture:",
							nativeResult.error ?? nativeResult.message,
						);
						void logNativeCaptureDiagnostics("start-native-screen-recording");
						if (!hasShownNativeWindowsFallbackToast.current) {
							hasShownNativeWindowsFallbackToast.current = true;
							toast.warning(
								t(
									"recording.nativeWindowsCaptureStartFailed",
									"Native Windows capture failed to start. Falling back to browser capture.",
								),
							);
						}
					} else if (!nativeResult.userNotified) {
						throw new Error(
							nativeResult.error ??
								nativeResult.message ??
								t(
									"recording.nativeStartFailed",
									"Failed to start native screen recording",
								),
						);
					} else {
						setRecording(false);
						cleanupCapturedMedia();
						return;
					}
				}

				if (nativeResult.success) {
					nativeScreenRecording.current = true;
					nativeWindowsRecording.current = useNativeWindowsCapture;
					if (shouldWarmStartNativeCapture) {
						nativeWarmStartActive.current = true;
						const pauseResult = await window.electronAPI.pauseNativeScreenRecording();
						if (startWasCancelled()) {
							return;
						}
						if (!pauseResult.success) {
							throw new Error(
								pauseResult.error ??
									pauseResult.message ??
									t(
										"recording.nativePauseBeforeCountdownFailed",
										"Failed to pause native capture before countdown",
									),
							);
						}

						setCountdownActive(true);
						try {
							const countdownResult =
								await window.electronAPI.startCountdown(countdownDelay);
							if (
								!countdownResult.success ||
								countdownResult.cancelled ||
								startWasCancelled()
							) {
								if (!startWasCancelled()) await cancelNativeCapture();
								return;
							}
						} finally {
							setCountdownActive(false);
						}

						const resumeResult = await window.electronAPI.resumeNativeScreenRecording();
						if (startWasCancelled()) {
							return;
						}
						if (!resumeResult.success) {
							throw new Error(
								resumeResult.error ??
									resumeResult.message ??
									t(
										"recording.nativeResumeAfterCountdownFailed",
										"Failed to resume native capture after countdown",
									),
							);
						}
						nativeWarmStartActive.current = false;
					}
					if (startWasCancelled()) {
						return;
					}

					const mainStartedAt = Date.now();
					micFallbackStartDelayMs.current = null;
					resetRecordingClock(mainStartedAt);

					// When native mic capture is unavailable or explicitly bypassed,
					// record mic via browser getUserMedia as a sidecar file.
					if (nativeResult.microphoneFallbackRequired && microphoneEnabled) {
						void logNativeCaptureDiagnostics("start-browser-microphone-fallback");
						console.info("Using browser microphone processing for this recording.");
						let micStream: MediaStream | null = null;
						try {
							const microphoneConstraints = createProcessedMicrophoneConstraints(
								microphoneDeviceId,
								browserMicrophoneProfile.current,
							);
							micFallbackRequestedConstraints.current = microphoneConstraints;
							micStream =
								await navigator.mediaDevices.getUserMedia(microphoneConstraints);
							micFallbackTrackSettings.current =
								createMicrophoneTrackSettingsSnapshot(micStream);
							micFallbackAudioInputDevices.current =
								await createAudioInputDeviceSnapshot().catch(() => null);
							console.info(
								"Browser microphone track settings:",
								micFallbackTrackSettings.current,
							);
							console.info(
								"Browser microphone audio input devices:",
								micFallbackAudioInputDevices.current,
							);
							micFallbackChunks.current = [];
							const recorder = new MediaRecorder(micStream, {
								mimeType: "audio/webm;codecs=opus",
								audioBitsPerSecond: AUDIO_BITRATE_VOICE,
							});
							micFallbackRecorderMetadata.current = {
								mimeType: recorder.mimeType,
								audioBitsPerSecond: AUDIO_BITRATE_VOICE,
								timesliceMs: RECORDER_TIMESLICE_MS,
							};
							resetMicFallbackTimingDiagnostics();
							micFallbackRecorderStartedAt.current = performance.now();
							recorder.ondataavailable = appendMicFallbackChunk;
							micFallbackStartDelayMs.current = Math.max(
								0,
								Date.now() - mainStartedAt,
							);
							recorder.start(RECORDER_TIMESLICE_MS);
							micFallbackRecorder.current = recorder;
							micStream.getAudioTracks()[0]?.addEventListener(
								"ended",
								() => {
									if (
										micFallbackRecorder.current === recorder &&
										nativeScreenRecording.current
									)
										toast.warning(
											t(
												"recording.microphoneEnded",
												"Microphone disconnected. Screen recording continues.",
											),
											{ duration: 10000 },
										);
								},
								{ once: true },
							);
						} catch (micError) {
							micStream?.getTracks().forEach((track) => track.stop());
							micFallbackStartDelayMs.current = null;
							micFallbackTrackSettings.current = null;
							micFallbackRequestedConstraints.current = null;
							micFallbackAudioInputDevices.current = null;
							micFallbackRecorderMetadata.current = null;
							resetMicFallbackTimingDiagnostics();
							console.warn("Browser microphone fallback failed:", micError);
							const permissionDenied =
								micError instanceof DOMException &&
								(micError.name === "NotAllowedError" ||
									micError.name === "SecurityError");
							toast.error(
								permissionDenied
									? t(
											"permissions.microphonePermissionDenied",
											"Microphone permission denied. Recording will continue without microphone audio.",
										)
									: t(
											"permissions.micContinuesWithoutAudio",
											"{{error}}. Recording will continue without microphone audio.",
											{ error: describeError(micError) },
										),
								{ id: MICROPHONE_FALLBACK_ERROR_TOAST_ID, duration: 10000 },
							);
						}
					}
					if (startWasCancelled()) {
						await stopMicFallbackRecorder();
						cleanupCapturedMedia();
						return;
					}

					setRecording(true);
					try {
						await window.electronAPI?.setRecordingState(true);
					} catch (stateError) {
						console.warn(
							"Failed to notify main process that native recording started:",
							stateError,
						);
					}

					return;
				}
			}

			if (startWasCancelled()) return;
			if (nativeWindowsCaptureStartFailed && countdownDelay > 0) {
				setCountdownActive(true);
				try {
					const result = await window.electronAPI.startCountdown(countdownDelay);
					if (!result.success || result.cancelled || startWasCancelled()) {
						cleanupCapturedMedia();
						return;
					}
				} finally {
					setCountdownActive(false);
				}
				recordingSessionTimestamp.current = Date.now();
				resetRecordingClock(recordingSessionTimestamp.current);
			}

			const browserCursorPolicy = resolveBrowserCaptureCursorPolicy({
				nativeWindowsCaptureStartFailed,
			});
			hideEditorOverlayCursorByDefault.current =
				browserCursorPolicy.hideEditorOverlayCursorByDefault;

			const wantsAudioCapture = microphoneEnabled || systemAudioEnabled;
			const browserCaptureSource = await resolveBrowserCaptureSource(selectedSource);
			if (startWasCancelled()) return;

			if (
				!browserCaptureSource?.id ||
				browserCaptureSource.id.startsWith("screen:fallback:") ||
				browserCaptureSource?.id?.startsWith("window:fallback:")
			) {
				throw new Error(
					t(
						"recording.sourceUnavailableForBrowser",
						"Selected display is not available for browser capture on this system.",
					),
				);
			}

			if (browserCursorPolicy.hideOsCursorBeforeRecording) {
				try {
					const hideCursorResult = await window.electronAPI.hideOsCursor?.();
					if (hideCursorResult && !hideCursorResult.success) {
						console.warn(
							"Could not hide OS cursor before recording.",
							hideCursorResult,
						);
					}
				} catch {
					console.warn("Could not hide OS cursor before recording.");
				}
			}

			// Browser media prompts can outlive the HUD. Route a late result through
			// startup cleanup so it releases the tracks and restores the cursor.
			const checkBrowserStart = () => {
				if (startWasCancelled()) throw new Error("Recording startup cancelled");
			};
			checkBrowserStart();
			let videoTrack: MediaStreamTrack | undefined;
			let systemAudioIncluded = false;
			const mediaDevices = navigator.mediaDevices as DesktopCaptureMediaDevices;
			const useLinuxPortal = selectedSource.id === "screen:linux-portal";
			const browserScreenVideoConstraints = {
				mandatory: {
					chromeMediaSource: CHROME_MEDIA_SOURCE,
					chromeMediaSourceId: browserCaptureSource.id,
					maxWidth: TARGET_WIDTH,
					maxHeight: TARGET_HEIGHT,
					maxFrameRate: TARGET_FRAME_RATE,
					minFrameRate: MIN_FRAME_RATE,
					googCaptureCursor: browserCursorPolicy.streamCursor === "always",
				},
				cursor: browserCursorPolicy.streamCursor,
			};

			if (wantsAudioCapture) {
				let screenMediaStream: MediaStream;
				const acquireLinuxPortalStream = (withAudio: boolean) =>
					mediaDevices.getDisplayMedia({
						audio: withAudio,
						video: {
							displaySurface: "monitor",
							width: { ideal: TARGET_WIDTH, max: TARGET_WIDTH },
							height: { ideal: TARGET_HEIGHT, max: TARGET_HEIGHT },
							frameRate: { ideal: TARGET_FRAME_RATE, max: TARGET_FRAME_RATE },
							cursor: browserCursorPolicy.streamCursor,
						},
						selfBrowserSurface: "exclude",
						surfaceSwitching: "exclude",
					});

				if (systemAudioEnabled) {
					try {
						screenMediaStream = useLinuxPortal
							? await acquireLinuxPortalStream(true)
							: await mediaDevices.getUserMedia({
									audio: {
										mandatory: {
											chromeMediaSource: CHROME_MEDIA_SOURCE,
											chromeMediaSourceId: browserCaptureSource.id,
										},
									},
									video: browserScreenVideoConstraints,
								});
					} catch (audioError) {
						checkBrowserStart();
						console.warn(
							"System audio capture failed, falling back to video-only:",
							audioError,
						);
						alert(
							t(
								"permissions.systemAudioUnavailable",
								"System audio is not available for this source. Recording will continue without system audio.",
							),
						);
						screenMediaStream = useLinuxPortal
							? await acquireLinuxPortalStream(false)
							: await mediaDevices.getUserMedia({
									audio: false,
									video: browserScreenVideoConstraints,
								});
					}
				} else {
					screenMediaStream = useLinuxPortal
						? await acquireLinuxPortalStream(false)
						: await mediaDevices.getUserMedia({
								audio: false,
								video: browserScreenVideoConstraints,
							});
				}

				screenStream.current = screenMediaStream;
				checkBrowserStart();
				stream.current = new MediaStream();

				// On Linux the portal may answer a system-audio request with a video-only
				// stream: whether the checkbox exists at all depends on the compositor and
				// on xdg-desktop-portal, not on us. Saying so out loud is the difference
				// between "the recording has no sound" and "the recording silently has no
				// sound".
				if (systemAudioEnabled && screenMediaStream.getAudioTracks().length === 0) {
					console.warn(
						"System audio was requested but the capture returned no audio track; continuing without it.",
					);
					alert(
						t(
							"permissions.systemAudioUnavailable",
							"System audio is not available for this source. Recording will continue without system audio.",
						),
					);
					setSystemAudioEnabled(false);
				}

				videoTrack = screenMediaStream.getVideoTracks()[0];
				if (!videoTrack) {
					throw new Error(
						t("recording.videoTrackUnavailable", "Video track is not available."),
					);
				}

				stream.current.addTrack(videoTrack);

				if (microphoneEnabled) {
					try {
						microphoneStream.current = await navigator.mediaDevices.getUserMedia(
							createProcessedMicrophoneConstraints(
								microphoneDeviceId,
								browserMicrophoneProfile.current,
							),
						);
					} catch (audioError) {
						checkBrowserStart();
						console.warn("Failed to get microphone access:", audioError);
						alert(
							t(
								"permissions.microphoneDenied",
								"Microphone access was denied. Recording will continue without microphone audio.",
							),
						);
						setMicrophoneEnabled(false);
					}
				}

				checkBrowserStart();
				const systemAudioTrack = screenMediaStream.getAudioTracks()[0];
				const micAudioTrack = microphoneStream.current?.getAudioTracks()[0];

				if (systemAudioTrack && micAudioTrack) {
					const context = new AudioContext({ sampleRate: 48000 });
					mixingContext.current = context;
					const systemSource = context.createMediaStreamSource(
						new MediaStream([systemAudioTrack]),
					);
					const micSource = context.createMediaStreamSource(
						new MediaStream([micAudioTrack]),
					);
					const micGain = context.createGain();
					micGain.gain.value = MIC_GAIN_BOOST;
					const destination = context.createMediaStreamDestination();

					systemSource.connect(destination);
					micSource.connect(micGain).connect(destination);

					const mixedTrack = destination.stream.getAudioTracks()[0];
					if (mixedTrack) {
						stream.current.addTrack(mixedTrack);
						systemAudioIncluded = true;
					}
				} else if (systemAudioTrack) {
					stream.current.addTrack(systemAudioTrack);
					systemAudioIncluded = true;
				} else if (micAudioTrack) {
					stream.current.addTrack(micAudioTrack);
				}
			} else {
				const mediaStream = useLinuxPortal
					? await mediaDevices.getDisplayMedia({
							audio: false,
							video: {
								displaySurface: selectedSource.id?.startsWith("window:")
									? "window"
									: "monitor",
								width: { ideal: TARGET_WIDTH, max: TARGET_WIDTH },
								height: { ideal: TARGET_HEIGHT, max: TARGET_HEIGHT },
								frameRate: { ideal: TARGET_FRAME_RATE, max: TARGET_FRAME_RATE },
								cursor: browserCursorPolicy.streamCursor,
							},
							selfBrowserSurface: "exclude",
							surfaceSwitching: "exclude",
						})
					: await mediaDevices.getUserMedia({
							audio: false,
							video: browserScreenVideoConstraints,
						});

				stream.current = mediaStream;
				checkBrowserStart();
				videoTrack = mediaStream.getVideoTracks()[0];
			}

			if (!stream.current || !videoTrack) {
				throw new Error(
					t("recording.mediaStreamUnavailable", "Media stream is not available."),
				);
			}

			try {
				await videoTrack.applyConstraints({
					frameRate: { ideal: TARGET_FRAME_RATE, max: TARGET_FRAME_RATE },
					width: { ideal: TARGET_WIDTH, max: TARGET_WIDTH },
					height: { ideal: TARGET_HEIGHT, max: TARGET_HEIGHT },
				} as MediaTrackConstraints);
			} catch (error) {
				console.warn(
					"Unable to lock 4K/60fps constraints, using best available track settings.",
					error,
				);
			}

			checkBrowserStart();
			releaseCaptureProbe.current = await prepareCaptureTrack(
				videoTrack,
				preparedStart.platform === "win32" && stream.current.getAudioTracks().length > 0,
				true,
			);
			checkBrowserStart();
			if (videoTrack.readyState === "ended") {
				throw new Error(
					t("recording.mediaStreamUnavailable", "Media stream is not available."),
				);
			}
			let {
				width = DEFAULT_WIDTH,
				height = DEFAULT_HEIGHT,
				frameRate = TARGET_FRAME_RATE,
			} = videoTrack.getSettings();

			width = Math.floor(width / CODEC_ALIGNMENT) * CODEC_ALIGNMENT;
			height = Math.floor(height / CODEC_ALIGNMENT) * CODEC_ALIGNMENT;

			const videoBitsPerSecond = computeBitrate(width, height);
			const mimeType = selectMimeType();

			console.log(
				`Recording at ${width}x${height} @ ${frameRate ?? TARGET_FRAME_RATE}fps using ${mimeType ?? "browser default"} / ${Math.round(
					videoBitsPerSecond / BITS_PER_MEGABIT,
				)} Mbps`,
			);

			const hasAudio = stream.current.getAudioTracks().length > 0;
			const audioBitsPerSecond = hasAudio
				? systemAudioIncluded
					? AUDIO_BITRATE_SYSTEM
					: AUDIO_BITRATE_VOICE
				: undefined;
			const recorder = new MediaRecorder(
				stream.current,
				createBrowserRecordingOptions({
					audioBitsPerSecond,
					mimeType,
					videoBitsPerSecond,
				}),
			);

			mediaRecorder.current = recorder;
			capturedBytes.current = 0;
			const timestamp = recordingSessionTimestamp.current ?? Date.now();
			const recordedChunks: Blob[] = [];
			let writer: ReturnType<typeof createBrowserRecordingWriter> | undefined;
			const samplePressure =
				preparedStart.platform === "win32"
					? capturePacing(
							videoTrack,
							Math.min(TARGET_FRAME_RATE, frameRate),
							RECORDER_TIMESLICE_MS,
						)
					: undefined;
			let receivedData = false;
			discardBrowserCapture.current = async () => writer?.discard();
			recorder.ondataavailable = (event) => {
				if (mediaRecorder.current !== recorder || !event.data?.size) return;
				capturedBytes.current += event.data.size;
				receivedData = true;
				if (!window.electronAPI.openBrowserCapture) {
					recordedChunks.push(event.data);
					return;
				}
				const extension = getVideoExtensionForMimeType(
					recorder.mimeType || event.data.type || mimeType,
				);
				writer ??= createBrowserRecordingWriter(
					`${RECORDING_FILE_PREFIX}${timestamp}${extension}`,
					() => {
						if (recorder.state !== "inactive") recorder.stop();
					},
				);
				writer.write(event.data);
				samplePressure?.(recorder.state === "recording");
			};
			recorder.onstop = async () => {
				if (mediaRecorder.current !== recorder) return;
				discardBrowserCapture.current = null;
				mediaRecorder.current = null;
				setRecording(false);
				setPaused(false);
				setFinalizing(true);
				const duration = getRecordingDurationMs(Date.now());
				cleanupCapturedMedia();
				try {
					await window.electronAPI.setRecordingState(false);
				} catch (stateError) {
					console.warn("Failed to reset main-process recording state:", stateError);
				}
				if (!receivedData) {
					await notifyRecordingFinalizationFailure(
						t("recording.saveFailed", "Failed to save the recording."),
					);
					return;
				}

				const recordingBlobType = recorder.mimeType || mimeType;
				const videoFileName = `${RECORDING_FILE_PREFIX}${timestamp}${getVideoExtensionForMimeType(recordingBlobType)}`;

				try {
					const saveLegacy = async () => {
						const raw = new Blob(recordedChunks, { type: recordingBlobType });
						const video = isWebmMimeType(recordingBlobType)
							? await fixWebmDuration(raw, duration)
							: raw;
						return window.electronAPI.storeRecordedVideo(
							await video.arrayBuffer(),
							videoFileName,
						);
					};
					const videoResult = writer ? await writer.finish() : await saveLegacy();
					if ("interrupted" in videoResult && videoResult.interrupted) {
						toast.error(
							t(
								"recording.slowDisk",
								"Recording stopped early. Check disk space and write speed.",
							),
						);
					}
					if (!videoResult.success) {
						console.error("Failed to store video:", videoResult.message);
						await notifyRecordingFinalizationFailure(
							videoResult.message ||
								t("recording.storeFailed", "Failed to store the recording."),
						);
						return;
					}

					if (videoResult.path) {
						const finalVideoPath = videoResult.path;
						// Launch the editor immediately (Optimistic UI), then close the HUD
						// window to release hardware and resources.
						await finalizeRecordingSession(finalVideoPath);
						await saveRecordingParts(finalVideoPath);
						setFinalizing(false);

						if (typeof window.electronAPI?.hudOverlayClose === "function") {
							console.log(
								"[useScreenRecorder:browser] Session finalized, closing HUD",
							);
							window.electronAPI.hudOverlayClose();
						}
					} else {
						await notifyRecordingFinalizationFailure(
							t("recording.saveFailed", "Failed to save the recording."),
						);
					}
				} catch (error) {
					console.error("Error saving recording:", error);
					if (writer) {
						await notifyRecordingFinalizationFailure(
							t(
								"recording.recoveryHint",
								"Could not finish saving. Free disk space, then restart the app to retry recovery. Keep the Cache folder intact.",
							),
						);
						return;
					}
					const message = error instanceof Error ? error.message : String(error);
					await notifyRecordingFinalizationFailure(
						t(
							"recording.finalizeFailedWithDetail",
							"Failed to finalize the recording. {{error}}",
							{ error: message },
						),
					);
				}
			};
			recorder.onerror = (event) => {
				// MediaRecorder follows an error with the last dataavailable event and stop.
				console.error("Browser recording interrupted:", event);
				if (mediaRecorder.current === recorder) {
					toast.warning(
						t(
							"recording.encoderInterrupted",
							"Recording was interrupted. Saving available data.",
						),
						{ duration: 10000 },
					);
				}
			};
			const mainStartedAt = Date.now();
			resetRecordingClock(mainStartedAt);
			recorder.start(RECORDER_TIMESLICE_MS);
			if (hasAudio) {
				// Ending the desktop source can leave other tracks, such as the microphone, live.
				const stopWhenVideoEnds = () => {
					if (recorder.state !== "inactive") recorder.stop();
				};
				const capturedVideoTrack = videoTrack;
				const mic = microphoneStream.current?.getAudioTracks()[0];
				const system = screenStream.current?.getAudioTracks()[0];
				const warnMic = () => {
					if (mediaRecorder.current === recorder && recorder.state !== "inactive")
						toast.warning(
							t(
								"recording.microphoneEnded",
								"Microphone disconnected. Screen recording continues.",
							),
							{ duration: 10000 },
						);
				};
				const warnSystem = () => {
					if (mediaRecorder.current === recorder && recorder.state !== "inactive")
						toast.warning(
							t(
								"recording.systemAudioEnded",
								"System audio disconnected. Screen recording continues.",
							),
							{ duration: 10000 },
						);
				};
				mic?.addEventListener("ended", warnMic, { once: true });
				system?.addEventListener("ended", warnSystem, { once: true });
				capturedVideoTrack.addEventListener("ended", stopWhenVideoEnds, { once: true });
				removeBrowserVideoEndedListener.current = () => {
					capturedVideoTrack.removeEventListener("ended", stopWhenVideoEnds);
					mic?.removeEventListener("ended", warnMic);
					system?.removeEventListener("ended", warnSystem);
				};
				if (capturedVideoTrack.readyState === "ended") stopWhenVideoEnds();
			}
			setRecording(true);
			try {
				await window.electronAPI?.setRecordingState(true);
			} catch (stateError) {
				console.warn("Failed to notify main process that recording started:", stateError);
			}
		} catch (error) {
			mediaRecorder.current = null;
			discardBrowserCapture.current = null;
			cleanupCapturedMedia();
			if (!startWasCancelled()) {
				console.error("Failed to start recording:", error);
				alert(
					error instanceof Error
						? t("permissions.failedToStart", "Failed to start recording: {{error}}", {
								error: error.message,
							})
						: t("permissions.failedToStartGeneric", "Failed to start recording"),
				);
			}
			setRecording(false);
			if (nativeScreenRecording.current) {
				await cancelNativeCapture();
				return;
			}
			try {
				await window.electronAPI?.setRecordingState(false);
			} catch (stateError) {
				console.warn("Failed to reset main-process recording state:", stateError);
			}
		} finally {
			try {
				await window.electronAPI.finishRecordingStartup();
			} catch (error) {
				console.warn("Failed to release recording startup protection:", error);
			}
			setHudSourceSelectionActive(false);
			startInFlight.current = false;
			setStarting(false);
		}
	};

	const pauseRecording = useCallback(() => {
		if (!recording || paused) return;
		if (nativeScreenRecording.current) {
			void (async () => {
				const result = await window.electronAPI.pauseNativeScreenRecording();
				if (!result.success) {
					console.error(
						"Failed to pause native screen recording:",
						result.error ?? result.message,
					);
					return;
				}

				pauseMicFallbackRecorder();
				const boundaryMs = Date.now();
				markRecordingPaused(boundaryMs);
				setPaused(true);
				try {
					await window.electronAPI.pauseCursorCapture(boundaryMs);
				} catch (error) {
					console.warn("Failed to pause cursor capture:", error);
				}
			})();
			return;
		}
		if (mediaRecorder.current?.state === "recording") {
			mediaRecorder.current.pause();
			void (async () => {
				const boundaryMs = Date.now();
				markRecordingPaused(boundaryMs);
				setPaused(true);
				try {
					await window.electronAPI.pauseCursorCapture(boundaryMs);
				} catch (error) {
					console.warn("Failed to pause cursor capture:", error);
				}
			})();
		}
	}, [markRecordingPaused, pauseMicFallbackRecorder, paused, recording]);

	const resumeRecording = useCallback(() => {
		if (!recording || !paused) return;
		if (nativeScreenRecording.current) {
			void (async () => {
				const result = await window.electronAPI.resumeNativeScreenRecording();
				if (!result.success) {
					console.error(
						"Failed to resume native screen recording:",
						result.error ?? result.message,
					);
					return;
				}

				resumeMicFallbackRecorder();
				const boundaryMs = Date.now();
				markRecordingResumed(boundaryMs);
				setPaused(false);
				try {
					await window.electronAPI.resumeCursorCapture(boundaryMs);
				} catch (error) {
					console.warn("Failed to resume cursor capture:", error);
				}
			})();
			return;
		}
		if (mediaRecorder.current?.state === "paused") {
			mediaRecorder.current.resume();
			void (async () => {
				const boundaryMs = Date.now();
				markRecordingResumed(boundaryMs);
				setPaused(false);
				try {
					await window.electronAPI.resumeCursorCapture(boundaryMs);
				} catch (error) {
					console.warn("Failed to resume cursor capture:", error);
				}
			})();
		}
	}, [markRecordingResumed, paused, recording, resumeMicFallbackRecorder]);

	const cancelRecording = useCallback(() => {
		if (finalizingRef.current) return;
		recordingStartGeneration.current += 1;
		if (!recording && !nativeScreenRecording.current) return;
		setPaused(false);
		markRecordingResumed(Date.now());

		if (nativeScreenRecording.current) {
			void cancelNativeCapture();
			return;
		}

		const recorder = mediaRecorder.current;
		if (recorder) {
			mediaRecorder.current = null;
			recorder.ondataavailable = null;
			recorder.onstop = null;
			recorder.onerror = null;
			const discard = discardBrowserCapture.current?.();
			if (discard) {
				setFinalizing(true);
				void discard
					.catch((error) => {
						setFinalizing(false, false);
						console.warn("Could not discard canceled recording", error);
						toast.error(
							t(
								"recording.discardFailed",
								"Could not remove the canceled recording. Check the recordings folder.",
							),
						);
					})
					.finally(() => setFinalizing(false));
			}
			discardBrowserCapture.current = null;
			cleanupCapturedMedia();
			if (recorder.state !== "inactive") {
				recorder.stop();
			}
			setRecording(false);
			void window.electronAPI?.setRecordingState(false).catch((error) => {
				console.warn("Failed to reset main-process recording state:", error);
			});
		}
	}, [
		cancelNativeCapture,
		cleanupCapturedMedia,
		markRecordingResumed,
		recording,
		setFinalizing,
		t,
	]);

	const toggleRecording = async () => {
		if (starting || countdownActive || finalizing) {
			return;
		}

		if (recording) {
			stopRecording.current();
			return;
		}

		startRecording();
	};

	const requestStop = useCallback(() => {
		if (mediaRecorder.current || nativeScreenRecording.current) stopRecording.current();
	}, []);
	const getCapturedBytes = useCallback(
		() => (mediaRecorder.current ? capturedBytes.current : null),
		[],
	);
	const getCaptureDrops = useCallback(() => {
		// Query the existing track only. A cloned stream or second decoder
		// would compete with the recorder on exactly the devices that struggle.
		const track = (stream.current?.getVideoTracks()[0] ??
			screenStream.current?.getVideoTracks()[0]) as
			| (MediaStreamTrack & { stats?: { discardedFrames?: number } })
			| undefined;
		const count = track?.stats?.discardedFrames;
		return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
			? count
			: null;
	}, []);
	const getAvailableCaptureBytes = useCallback(
		() =>
			mediaRecorder.current || nativeScreenRecording.current
				? availableCaptureBytes.current
				: null,
		[],
	);

	return {
		recording,
		stopRecording: requestStop,
		microphoneMeterTrack:
			recording && microphoneEnabled
				? (microphoneStream.current?.getAudioTracks()[0] ??
					micFallbackRecorder.current?.stream?.getAudioTracks()[0] ??
					null)
				: null,
		systemMeterTrack:
			recording && systemAudioEnabled
				? (screenStream.current?.getAudioTracks()[0] ?? null)
				: null,
		getCapturedBytes,
		getCaptureDrops,
		getAvailableCaptureBytes,
		paused,
		finalizing,
		countdownActive,
		toggleRecording,
		pauseRecording,
		resumeRecording,
		cancelRecording,
		preparePermissions,
		isMacOS,
		microphoneEnabled,
		setMicrophoneEnabled: persistMicrophoneEnabled,
		microphoneVoiceProcessing,
		canChangeVoiceProcessing,
		setMicrophoneVoiceProcessing: persistMicrophoneVoiceProcessing,
		microphoneDeviceId,
		setMicrophoneDeviceId: persistMicrophoneDeviceId,
		systemAudioEnabled,
		setSystemAudioEnabled: persistSystemAudioEnabled,
		countdownDelay,
		setCountdownDelay,
		captureRegion,
		selectCaptureRegion,
		clearCaptureRegion,
	};
}
