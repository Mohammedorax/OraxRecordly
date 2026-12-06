import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/components/ui/toast";
import type { ExportSettings } from "@/lib/exporter/types";
import type { ExportRunnerInput } from "./exportRunnerSupport";
import { useExportDialogActions } from "./useExportDialogActions";
import { useExportRunner } from "./useExportRunner";
import { useExportSession } from "./useExportSession";

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useCallback: (callback: unknown) => callback,
	useRef: (current: unknown) => ({ current }),
	useState: (initial: unknown) => [initial, vi.fn()],
}));
vi.mock("@/contexts/I18nContext", () => ({
	useI18n: () => ({ locale: "en" }),
	useScopedT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock("./buildExportRenderOptions", () => ({ buildExportRenderOptions: () => ({}) }));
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
		video: { currentTime: 5, duration: 5 },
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

	it("stops before encoding when the selected work drive is offline", async () => {
		const disk = vi.fn().mockResolvedValue({
			success: false,
			workingFolderUnavailable: true,
			path: "X:/scratch",
		});
		const { handleExport, playback } = createRunner(disk, "D:/exports/test.mp4");
		await handleExport({ format: "mp4" });
		expect(disk).toHaveBeenCalledTimes(1);
		expect(playback.pause).not.toHaveBeenCalled();
		const [[report]] = vi.mocked(window.electronAPI.writeExportedVideoToPath).mock.calls;
		expect(JSON.parse(new TextDecoder().decode(report))).toMatchObject({
			success: false,
			phase: "preflight",
			error: expect.stringContaining("Reconnect the drive"),
		});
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

	it.each([
		{ quality: "good", message: "Encoding this timeline" },
		{ quality: "source", message: "If the video needs re-encoding" },
	] as const)("reports the encoding estimate for $quality quality when applicable", async ({
		quality,
		message,
	}) => {
		const disk = vi
			.fn()
			.mockResolvedValue({ success: true, availableBytes: 1024 ** 3, path: "D:/scratch" });
		const { handleExport, playback, finalizeExportedVideo } = createRunner(disk);
		playback.video.duration = 86400;
		legacyExport.mockResolvedValueOnce({ success: true, tempFilePath: "legacy.mp4" });
		finalizeExportedVideo.mockResolvedValueOnce({ canceled: true });
		const warning = vi.spyOn(toast, "warning").mockImplementation(() => "test-warning");
		try {
			await handleExport({ format: "mp4", quality });
			expect(finalizeExportedVideo).toHaveBeenCalledTimes(1);
			expect(warning).toHaveBeenCalledWith(expect.stringContaining(message));
		} finally {
			warning.mockRestore();
		}
	});

	it("does not add the completed file to the scratch peak again on the same drive", async () => {
		const disk = vi.fn().mockResolvedValue({ success: true, availableBytes: 2 * 1024 ** 3 });
		const { handleExport, playback, finalizeExportedVideo } = createRunner(disk);
		window.electronAPI.getExportDirectory = vi
			.fn()
			.mockResolvedValue({ success: true, path: "D:/exports" });
		playback.video.duration = 20000;
		legacyExport.mockResolvedValueOnce({ success: true, tempFilePath: "legacy.mp4" });
		finalizeExportedVideo.mockResolvedValueOnce({ canceled: true });
		const warning = vi.spyOn(toast, "warning").mockImplementation(() => "test-warning");
		try {
			await handleExport({ format: "mp4", quality: "good" });
			expect(disk.mock.calls).toEqual([
				[undefined, "export-temp"],
				["D:/exports", undefined],
			]);
			expect(
				warning.mock.calls.some(([message]) =>
					String(message).includes("Encoding this timeline"),
				),
			).toBe(false);
			expect(finalizeExportedVideo).toHaveBeenCalledTimes(1);
		} finally {
			warning.mockRestore();
		}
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
