import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExportSettings } from "@/lib/exporter/types";
import type { ExportRunnerInput } from "./exportRunnerSupport";
import { useExportDialogActions } from "./useExportDialogActions";
import { useExportRunner } from "./useExportRunner";
import { useExportSession } from "./useExportSession";

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useCallback: (callback: unknown) => callback,
	useRef: (current: unknown) => ({ current }),
	useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()],
}));
vi.mock("@/contexts/I18nContext", () => ({
	useI18n: () => ({ locale: "en" }),
	useScopedT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock("./buildExportRenderOptions", () => ({ buildExportRenderOptions: () => ({}) }));
vi.mock("@/components/ui/toast", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
vi.mock("./exportRunnerSupport", () => ({
	showExportErrorToast: vi.fn(),
	useExportSuccessToast: () => vi.fn(),
}));
vi.mock("@/lib/exporter/gifExporter", () => ({
	GifExporter: class {
		async export() {
			return { success: true, blob: new Blob(["GIF"]) };
		}
	},
}));
vi.mock("@/lib/exporter/modernVideoExporter", () => ({
	ModernVideoExporter: class {
		async export() {
			return { success: true, tempFilePath: "black.mp4", metrics: { sampledLuma: 0 } };
		}
	},
}));
const legacyExport = vi.hoisted(() => vi.fn());
vi.mock("@/lib/exporter/videoExporter", () => ({
	VideoExporter: class {
		export = legacyExport;
	},
}));

const gifSettings = {
	format: "gif",
	alwaysAskExportLocation: true,
	gifConfig: { width: 320, height: 180, frameRate: 15, loop: true, sizePreset: "medium" },
} satisfies ExportSettings;

function deferDiskSpace() {
	let finish: () => void = () => undefined;
	const promise = new Promise<{ success: false }>((resolve) => {
		finish = () => resolve({ success: false });
	});
	return { finish, read: vi.fn(() => promise) };
}

function createRunner(getAvailableDiskSpace = vi.fn(), smokeOutputPath: string | null = null) {
	const discardExportedTemp = vi.fn().mockResolvedValue({ success: true });
	const finalizeExportedVideo = vi.fn();
	vi.stubGlobal("window", {
		close: vi.fn(),
		electronAPI: {
			writeExportedVideoToPath: vi.fn().mockResolvedValue({ success: true }),
			getAvailableDiskSpace,
			discardExportedTemp,
			finalizeExportedVideo,
			openExportStream: vi
				.fn()
				.mockResolvedValue({ success: true, streamId: "gif", tempPath: "share.gif" }),
			writeExportStreamChunk: vi.fn().mockResolvedValue({ success: true }),
			closeExportStream: vi.fn().mockResolvedValue({ success: true, tempPath: "share.gif" }),
		},
	});
	const exportSession = useExportSession();
	const playback = {
		video: { currentTime: 5 },
		pause: vi.fn(),
		play: vi.fn().mockResolvedValue(undefined),
	};
	const { handleExport } = useExportRunner({
		videoPath: "recording.mp4",
		videoPlaybackRef: { current: playback },
		isPlaying: true,
		appearance: {},
		timeline: {},
		exportSettings: {
			exportPipelineModel: "modern",
			exportQuality: "good",
			exportEncodingMode: "balanced",
			mp4FrameRate: 30,
		},
		audio: {},
		exportSession,
		smokeExportConfig: { enabled: smokeOutputPath !== null, outputPath: smokeOutputPath },
		ensureSupportedMp4SourceDimensions: vi.fn().mockResolvedValue({ width: 320, height: 180 }),
		remountPreview: vi.fn(),
	} as unknown as ExportRunnerInput);
	return { exportSession, handleExport, playback, discardExportedTemp, finalizeExportedVideo };
}

afterEach(() => vi.unstubAllGlobals());

describe("editor export lifecycle", () => {
	it("restores a saved project's queue after a restart but never auto-runs or stores paths", () => {
		let stored: unknown;
		const api = {
			getAppSetting: vi.fn(() => stored),
			setAppSetting: vi.fn((_key: string, value: unknown) => {
				stored = structuredClone(value);
				return true;
			}),
			finalizeExportedVideo: vi.fn(),
		};
		vi.stubGlobal("window", { electronAPI: api });
		vi.stubGlobal("electronAPI", api);
		const id = "d6f23c05-b3db-45ac-9d16-bfe7ac087ca1";
		const job: ExportSettings = {
			format: "gif",
			gifConfig: {
				frameRate: 20,
				loop: false,
				width: 640,
				height: 360,
				sizePreset: "medium",
			},
		};
		useExportSession(null, "private.mp4").setQueue([job]);
		expect(api.setAppSetting).not.toHaveBeenCalled();
		useExportSession("private.recordly", "private.mp4", id).setQueue([job]);
		expect(JSON.stringify(stored)).not.toContain("private");
		const restored = useExportSession("renamed.recordly", "private.mp4", id);
		expect(restored.queue).toMatchObject([{ ...job, alwaysAskExportLocation: true }]);
		expect(api.finalizeExportedVideo).not.toHaveBeenCalled();
		restored.setQueue([]);
		expect(useExportSession("renamed.recordly", "private.mp4", id).queue).toEqual([]);
	});
	it("keeps a completed render on IPC rejection and blocks new renders until it is handled", async () => {
		const { handleExport, exportSession, finalizeExportedVideo } = createRunner();
		finalizeExportedVideo.mockRejectedValueOnce(new Error("Storage disconnected"));
		await handleExport(gifSettings);
		expect(exportSession.pendingExportSaveRef.current?.tempFilePath).toBe("share.gif");
		expect(exportSession.setExportError).toHaveBeenCalledWith("Storage disconnected");
		await handleExport(gifSettings);
		expect(finalizeExportedVideo).toHaveBeenCalledOnce();
	});
	it("reports the actual saved path to the queue only after a successful save", async () => {
		const { handleExport, finalizeExportedVideo } = createRunner();
		finalizeExportedVideo.mockResolvedValueOnce({ success: true, path: "D:/movie.gif" });
		vi.stubGlobal("document", { hasFocus: () => true });
		await expect(handleExport(gifSettings)).resolves.toBe("D:/movie.gif");
	});
	it("saves GIFs to the configured directory and retains the render for retry on failure", async () => {
		const { exportSession, handleExport, finalizeExportedVideo } = createRunner();
		window.electronAPI.getExportDirectory = vi.fn().mockResolvedValue({
			success: true,
			path: "D:/exports",
		});
		finalizeExportedVideo.mockResolvedValueOnce({ success: false, message: "Disk full" });
		await handleExport({ ...gifSettings, alwaysAskExportLocation: false });
		expect(finalizeExportedVideo).toHaveBeenCalledWith(
			expect.objectContaining({ saveDirectory: "D:/exports", tempPath: "share.gif" }),
		);
		expect(exportSession.pendingExportSaveRef.current?.tempFilePath).toBe("share.gif");
		expect(exportSession.setShowExportDropdown).toHaveBeenLastCalledWith(true);
	});

	it("reports a low-space smoke export before closing without encoding", async () => {
		const { handleExport, playback } = createRunner(
			vi.fn().mockResolvedValue({ success: true, availableBytes: 1024 }),
			"test.mp4",
		);
		await handleExport({ format: "mp4" });
		const [[buffer, path]] = vi.mocked(window.electronAPI.writeExportedVideoToPath).mock.calls;
		expect(path).toBe("test.mp4.report.json");
		expect(JSON.parse(new TextDecoder().decode(buffer))).toMatchObject({
			success: false,
			phase: "preflight",
			format: "mp4",
			availableBytes: 1024,
		});
		expect(playback.pause).not.toHaveBeenCalled();
		expect(window.close).toHaveBeenCalledOnce();
	});

	it("checks the export scratch and destination volumes before encoding", async () => {
		const diskSpace = vi
			.fn()
			.mockResolvedValueOnce({ success: true, availableBytes: 4 * 1024 ** 3 })
			.mockResolvedValueOnce({ success: true, availableBytes: 1024 });
		const { handleExport, playback } = createRunner(diskSpace, "D:/output/movie.mp4");
		await handleExport({ format: "mp4" });
		expect(diskSpace.mock.calls).toEqual([
			[undefined, "export-temp"],
			["D:/output/movie.mp4", "output-file"],
		]);
		expect(playback.pause).not.toHaveBeenCalled();
	});

	it("allows one export during preflight and restores playback once after sharing", async () => {
		const diskSpace = deferDiskSpace();
		const { handleExport, playback, exportSession } = createRunner(diskSpace.read);
		const first = handleExport(gifSettings, { destination: "share" });
		const duplicate = handleExport(gifSettings, { destination: "share" });
		expect(diskSpace.read).toHaveBeenCalledTimes(1);
		expect(playback.pause).not.toHaveBeenCalled();
		diskSpace.finish();
		await expect(duplicate).resolves.toBeUndefined();
		await expect(first).resolves.toBe("share.gif");
		expect(playback.pause).toHaveBeenCalledTimes(1);
		expect(playback.play).toHaveBeenCalledTimes(1);
		expect(exportSession.exportRunActiveRef.current).toBe(false);
	});

	it("releases the guard without touching playback when canceled during preflight", async () => {
		const diskSpace = deferDiskSpace();
		const { handleExport, playback, exportSession } = createRunner(diskSpace.read);
		const first = handleExport(gifSettings, { destination: "share" });
		exportSession.cancelledExportRunIdRef.current = exportSession.exportRunIdRef.current;
		exportSession.exportRunIdRef.current += 1;
		diskSpace.finish();
		await expect(first).resolves.toBeUndefined();
		expect(playback.pause).not.toHaveBeenCalled();
		expect(playback.play).not.toHaveBeenCalled();
		await expect(handleExport(gifSettings, { destination: "share" })).resolves.toBe(
			"share.gif",
		);
	});

	it("discards the black temporary output before retrying MP4 on the legacy renderer", async () => {
		const { handleExport, discardExportedTemp } = createRunner();
		legacyExport.mockImplementationOnce(async () => {
			expect(discardExportedTemp).toHaveBeenCalledExactlyOnceWith("black.mp4");
			return { success: true, tempFilePath: "legacy.mp4" };
		});
		await expect(handleExport({ format: "mp4" }, { destination: "share" })).resolves.toBe(
			"legacy.mp4",
		);
	});

	it("retains a completed export across dismissal, project changes and a new queue attempt", async () => {
		const { exportSession, handleExport, finalizeExportedVideo, discardExportedTemp } =
			createRunner();
		finalizeExportedVideo.mockResolvedValueOnce({ success: false, canceled: true });
		await handleExport(gifSettings);
		const pending = exportSession.pendingExportSaveRef.current;
		expect(pending?.tempFilePath).toBe("share.gif");
		const reopen = (videoPath: string | null) =>
			useExportDialogActions({
				videoPath,
				videoPlaybackRef: { current: null },
				hasCaptionsForSidecar: false,
				settings: {} as Parameters<typeof useExportDialogActions>[0]["settings"],
				session: exportSession,
				handleExport,
				showExportSuccessToast: vi.fn(),
			});
		reopen("recording.mp4").handleExportDropdownClose();
		expect(exportSession.setShowExportDropdown).toHaveBeenLastCalledWith(false);
		reopen(null).handleOpenExportDropdown();
		expect(exportSession.setShowExportDropdown).toHaveBeenLastCalledWith(true);
		const changed = reopen("changed.mp4");
		changed.handleStartExportFromDropdown("run");
		await changed.prepareExportForShare();
		await handleExport(gifSettings);
		expect(exportSession.pendingExportSaveRef.current).toBe(pending);
		expect(discardExportedTemp).not.toHaveBeenCalled();
		expect(finalizeExportedVideo).toHaveBeenCalledOnce();
		finalizeExportedVideo.mockResolvedValueOnce({ success: true, path: "saved.gif" });
		await changed.handleRetrySaveExport();
		expect(finalizeExportedVideo).toHaveBeenLastCalledWith(
			expect.objectContaining({ tempPath: "share.gif" }),
		);
		expect(exportSession.pendingExportSaveRef.current).toBeNull();
		expect(discardExportedTemp).not.toHaveBeenCalled();
	});

	it("discards once on an explicit request and never during a save", () => {
		const { exportSession, discardExportedTemp } = createRunner();
		exportSession.pendingExportSaveRef.current = {
			fileName: "test.mp4",
			tempFilePath: "test.temp",
		};
		exportSession.exportRunActiveRef.current = true;
		exportSession.discardPendingExport();
		expect(discardExportedTemp).not.toHaveBeenCalled();
		exportSession.exportRunActiveRef.current = false;
		exportSession.discardPendingExport();
		exportSession.discardPendingExport();
		expect(discardExportedTemp).toHaveBeenCalledExactlyOnceWith("test.temp");
		expect(exportSession.pendingExportSaveRef.current).toBeNull();
	});

	it("serializes Save Again and protects its pending file until the dialog settles", async () => {
		const { exportSession, handleExport, finalizeExportedVideo, discardExportedTemp } =
			createRunner();
		const showExportSuccessToast = vi.fn();
		const actions = useExportDialogActions({
			videoPath: "recording.mp4",
			videoPlaybackRef: { current: null },
			hasCaptionsForSidecar: false,
			settings: {} as Parameters<typeof useExportDialogActions>[0]["settings"],
			session: exportSession,
			handleExport,
			showExportSuccessToast,
		});
		exportSession.pendingExportSaveRef.current = {
			fileName: "video.mp4",
			tempFilePath: "temp.mp4",
		};
		finalizeExportedVideo.mockResolvedValueOnce({ success: true, path: "saved.mp4" });
		const first = actions.handleRetrySaveExport();
		const duplicate = actions.handleRetrySaveExport();
		actions.handleExportDropdownClose();
		await expect(handleExport(gifSettings, { destination: "share" })).resolves.toBeUndefined();
		await Promise.all([first, duplicate]);
		expect(finalizeExportedVideo).toHaveBeenCalledTimes(1);
		expect(discardExportedTemp).not.toHaveBeenCalled();
		expect(showExportSuccessToast).toHaveBeenCalledExactlyOnceWith("saved.mp4");
		expect(exportSession.pendingExportSaveRef.current).toBeNull();
	});
});
