import { type RefObject, useCallback } from "react";
import { toast } from "@/components/ui/toast";
import { useScopedT } from "@/contexts/I18nContext";
import type { ExportFormat, ExportSettings } from "@/lib/exporter";
import { resolveExportStartSettings } from "../exportStartSettings";
import type { VideoPlaybackRef } from "../VideoPlayback";
import type { useExportSession } from "./useExportSession";
import type { useExportSettings } from "./useExportSettings";

type ExportSession = ReturnType<typeof useExportSession>;
type ExportSettingsState = ReturnType<typeof useExportSettings>;

type UseExportDialogActionsInput = {
	videoPath: string | null;
	videoPlaybackRef: RefObject<VideoPlaybackRef | null>;
	hasCaptionsForSidecar: boolean;
	settings: ExportSettingsState;
	session: ExportSession;
	handleExport: (
		settings: ExportSettings,
		options?: { destination?: "download" | "share" },
	) => Promise<string | undefined>;
	showExportSuccessToast: (filePath: string) => void;
};

export function useExportDialogActions({
	videoPath,
	videoPlaybackRef,
	hasCaptionsForSidecar,
	settings,
	session,
	handleExport,
	showExportSuccessToast,
}: UseExportDialogActionsInput) {
	const t = useScopedT("editor");

	const handleOpenExportDropdown = useCallback(() => {
		if (!videoPath) {
			toast.error(t("export.noVideoLoaded", "No video loaded"));
			return;
		}
		if (session.exportRunActiveRef.current) {
			session.setShowExportDropdown(true);
			return;
		}

		if (session.hasPendingExportSave) {
			session.setShowExportDropdown(true);
			session.setExportError(
				t(
					"export.saveCanceledPendingSave",
					"Save dialog canceled. Click Save Again to save without re-rendering.",
				),
			);
			return;
		}
		session.setShowExportDropdown(true);
		session.setExportProgress(null);
		session.setExportError(null);
		session.setExportedFilePath(undefined);
	}, [videoPath, session, t]);

	const resolveCurrentSettings = useCallback(
		(exportFormat: ExportFormat = settings.exportFormat) => {
			const video = videoPlaybackRef.current?.video;
			if (!videoPath) {
				toast.error(t("export.noVideoLoaded", "No video loaded"));
				return null;
			}
			if (!video) {
				toast.error(t("export.videoNotReady", "Video not ready"));
				return null;
			}
			if (video.videoWidth <= 0 || video.videoHeight <= 0) {
				toast.error(t("export.videoMetadataLoading", "Video metadata is still loading"));
				return null;
			}

			return resolveExportStartSettings({
				sourceWidth: video.videoWidth,
				sourceHeight: video.videoHeight,
				exportFormat,
				includeCaptionSidecar: hasCaptionsForSidecar && settings.includeCaptionSidecar,
				showRecordingLabel: settings.showRecordingLabel !== false,
				alwaysAskExportLocation: settings.alwaysAskExportLocation === true,
				exportEncodingMode: settings.exportEncodingMode,
				exportQuality: settings.exportQuality,
				mp4FrameRate: settings.mp4FrameRate,
				exportBackendPreference: settings.exportBackendPreference,
				exportPipelineModel: settings.exportPipelineModel,
				gifFrameRate: settings.gifFrameRate,
				gifLoop: settings.gifLoop,
				gifSizePreset: settings.gifSizePreset,
			});
		},
		[videoPath, videoPlaybackRef, hasCaptionsForSidecar, settings, t],
	);

	const handleStartExportFromDropdown = useCallback(() => {
		if (session.exportRunActiveRef.current) return;
		const resolvedSettings = resolveCurrentSettings();
		if (!resolvedSettings) return;
		session.setExportError(null);
		session.setExportedFilePath(undefined);
		session.setShowExportDropdown(true);
		void handleExport(resolvedSettings, { destination: "download" });
	}, [resolveCurrentSettings, session, handleExport]);

	const prepareExportForShare = useCallback(async () => {
		if (session.exportRunActiveRef.current) return undefined;
		const resolvedSettings = resolveCurrentSettings("mp4");
		if (!resolvedSettings) return undefined;
		session.setExportError(null);
		session.setShowExportDropdown(false);
		return handleExport(resolvedSettings, { destination: "share" });
	}, [resolveCurrentSettings, session, handleExport]);

	const handleCancelExport = useCallback(() => {
		if (
			!session.isExporting ||
			!session.exportRunActiveRef.current ||
			session.cancelledExportRunIdRef.current !== null
		) {
			return;
		}
		session.cancelledExportRunIdRef.current = session.exportRunIdRef.current;
		session.exportRunIdRef.current += 1;
		window.electronAPI?.cancelExportSave?.();
		session.exporterRef.current?.cancel();
		session.exporterRef.current = null;
		toast.info(t("export.canceled", "Export canceled"));
		session.clearPendingExportSave();
		session.setShowExportDropdown(false);
		session.setExportProgress(null);
		session.setExportError(null);
		session.setExportedFilePath(undefined);
	}, [session, t]);

	const handleExportDropdownClose = useCallback(() => {
		if (session.exportRunActiveRef.current) return;
		session.clearPendingExportSave();
		session.setShowExportDropdown(false);
		session.setExportProgress(null);
		session.setExportError(null);
	}, [session]);

	const handleRetrySaveExport = useCallback(async () => {
		const pendingSave = session.pendingExportSaveRef.current;
		if (!pendingSave || session.exportRunActiveRef.current) return;
		session.exportRunActiveRef.current = true;
		let saveResult: { success: boolean; path?: string; message?: string; canceled?: boolean };
		try {
			saveResult = pendingSave.tempFilePath
				? await window.electronAPI.finalizeExportedVideo({
						tempPath: pendingSave.tempFilePath,
						fileName: pendingSave.fileName,
						expected: pendingSave.expected,
						outputPath: null,
						captionSidecar: pendingSave.captionSidecar,
					})
				: pendingSave.arrayBuffer
					? await window.electronAPI.saveExportedVideo(
							pendingSave.arrayBuffer,
							pendingSave.fileName,
							pendingSave.captionSidecar,
						)
					: {
							success: false,
							message: t("export.noPendingExportSave", "No pending export to save"),
						};
		} catch (error) {
			saveResult = {
				success: false,
				message: error instanceof Error ? error.message : undefined,
			};
		} finally {
			session.exportRunActiveRef.current = false;
		}
		if (session.pendingExportSaveRef.current !== pendingSave) return;

		if (saveResult.canceled) {
			session.setExportError(
				t(
					"export.saveCanceledPendingSave",
					"Save dialog canceled. Click Save Again to save without re-rendering.",
				),
			);
			toast.info(t("export.saveCanceledTryAgain", "Save canceled. You can try again."));
			return;
		}
		if (saveResult.success && saveResult.path) {
			session.pendingExportSaveRef.current = null;
			session.setHasPendingExportSave(false);
			session.setExportError(null);
			session.setExportedFilePath(saveResult.path);
			showExportSuccessToast(saveResult.path);
			session.setShowExportDropdown(true);
			return;
		}

		const errorMessage =
			saveResult.message || t("export.failedToSaveVideo", "Failed to save video");
		session.setExportError(errorMessage);
		toast.error(errorMessage);
	}, [session, showExportSuccessToast, t]);

	const revealExportedFile = useCallback(async () => {
		if (!session.exportedFilePath) return;
		try {
			const result = await window.electronAPI.revealInFolder(session.exportedFilePath);
			if (!result.success) {
				toast.error(
					result.error ||
						result.message ||
						t("export.failedToRevealInFolder", "Failed to reveal item in folder."),
				);
			}
		} catch (error) {
			toast.error(
				t("export.revealFailedWithError", "Failed to reveal item in folder: {{error}}", {
					error: String(error),
				}),
			);
		}
	}, [session.exportedFilePath, t]);

	return {
		handleOpenExportDropdown,
		handleStartExportFromDropdown,
		prepareExportForShare,
		handleCancelExport,
		handleExportDropdownClose,
		handleRetrySaveExport,
		revealExportedFile,
	};
}
