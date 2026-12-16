import { type RefObject, useCallback } from "react";
import { toast } from "@/components/ui/toast";
import { useScopedT } from "@/contexts/I18nContext";
import type { ExportFormat, ExportSettings } from "@/lib/exporter";
import { resolveExportStartSettings } from "../exportStartSettings";
import type { VideoPlaybackRef } from "../VideoPlayback";
import { recordExportHistory } from "./exportHistory";
import { addExportVariant, type ExportAction, runExportVariants } from "./exportQueue";
import type { useExportSession } from "./useExportSession";
import type { useExportSettings } from "./useExportSettings";

type ExportSession = ReturnType<typeof useExportSession>;
type ExportSettingsState = ReturnType<typeof useExportSettings>;

type UseExportDialogActionsInput = {
	revision?: RefObject<object | null>;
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
	revision,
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
		if (session.exportRunActiveRef.current) {
			session.setShowExportDropdown(true);
			return;
		}

		if (session.pendingExportSaveRef.current) {
			session.setShowExportDropdown(true);
			if (!session.exportError)
				session.setExportError(
					t(
						"exportQueue.pending",
						"The rendered file is ready. Save it again without re-rendering.",
					),
				);
			return;
		}
		if (!videoPath) {
			toast.error(t("export.noVideoLoaded", "No video loaded"));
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

	const handleStartExportFromDropdown = useCallback(
		(action?: ExportAction) => {
			if (
				session.exportRunActiveRef.current ||
				session.runningQueue.current ||
				session.pendingExportSaveRef.current
			)
				return;
			const resolvedSettings = resolveCurrentSettings();
			if (!resolvedSettings) return;
			if (action === "add") {
				if (
					session.queue.some(
						(job) => JSON.stringify(job) === JSON.stringify(resolvedSettings),
					)
				) {
					toast.info(
						t("exportQueue.duplicate", "These settings are already in the queue."),
					);
					return;
				}
				session.setQueue((jobs) => addExportVariant(jobs, resolvedSettings));
				return;
			}
			session.setExportError(null);
			session.setExportedFilePath(undefined);
			session.setShowExportDropdown(true);
			if (action === "run") {
				const start = revision?.current;
				if (!start || !session.queue.length) return;
				session.runningQueue.current = true;
				void runExportVariants(
					session.queue,
					async (job) => {
						session.setShowExportDropdown(true);
						session.setExportedFilePath(undefined);
						const saved = await handleExport(job, { destination: "download" });
						return saved
							? "saved"
							: session.pendingExportSaveRef.current
								? "pending"
								: "stopped";
					},
					() => revision?.current === start,
					(done) => {
						const remove = () =>
							session.setQueue((jobs) => jobs.filter((job) => job !== done));
						// A pending temp belongs to this session only. Keep its settings
						// across restarts until a retry succeeds or the user discards it.
						if (session.pendingExportSaveRef.current)
							session.pendingQueueCompletion.current = remove;
						else remove();
					},
				)
					.then((result) => {
						if (result === "changed")
							toast.info(
								t(
									"exportQueue.changed",
									"Queue paused because the project changed.",
								),
							);
					})
					.catch(() => {
						session.setExportError(t("export.exportFailed", "Export failed"));
						session.setShowExportDropdown(true);
					})
					.finally(() => {
						session.runningQueue.current = false;
					});
				return;
			}
			void handleExport(resolvedSettings, { destination: "download" });
		},
		[resolveCurrentSettings, session, handleExport, revision, t],
	);

	const prepareExportForShare = useCallback(async () => {
		if (session.exportRunActiveRef.current || session.runningQueue.current) return undefined;
		if (session.pendingExportSaveRef.current) {
			session.setShowExportDropdown(true);
			return undefined;
		}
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
		session.setShowExportDropdown(false);
		session.setExportProgress(null);
		session.setExportError(null);
		session.setExportedFilePath(undefined);
	}, [session, t]);

	const handleExportDropdownClose = useCallback(() => {
		if (session.exportRunActiveRef.current) return;
		session.setShowExportDropdown(false);
		session.setExportProgress(null);
		// Dismissal is reversible. Only Save Again or an explicit discard
		// releases an already-rendered file during the editor session.
		if (!session.pendingExportSaveRef.current) session.setExportError(null);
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
			recordExportHistory({
				path: saveResult.path,
				name: pendingSave.fileName,
				format: pendingSave.fileName.toLowerCase().endsWith(".gif") ? "gif" : "mp4",
			});
			session.pendingExportSaveRef.current = null;
			session.pendingQueueCompletion.current?.();
			session.pendingQueueCompletion.current = null;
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
