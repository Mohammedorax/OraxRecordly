import { Card, ProgressBar } from "@heroui/react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { DownloadSimple as Download } from "@/components/ui/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { toast } from "@/components/ui/toast";
import type { useI18n } from "@/contexts/I18nContext";
import { useShortcuts } from "@/contexts/ShortcutsContext";
import {
	estimateMp4ExportSizeBytes,
	formatEstimatedExportSize,
} from "@/lib/exporter/exportSizeEstimate";
import { isExportShortcut } from "@/lib/shortcuts";
import { ExportSettingsMenu } from "../ExportSettingsMenu";
import { type ExportAction, MAX_EXPORT_VARIANTS } from "../export/exportQueue";
import type { useExportDimensions } from "../export/useExportDimensions";
import type { useExportSession } from "../export/useExportSession";
import type { useExportSettings } from "../export/useExportSettings";
import type { useExportStatusViewModel } from "../export/useExportStatusViewModel";

type Props = {
	t: ReturnType<typeof useI18n>["t"];
	exportSettings: ReturnType<typeof useExportSettings>;
	exportSession: ReturnType<typeof useExportSession>;
	exportDimensions: ReturnType<typeof useExportDimensions>;
	exportStatus: ReturnType<typeof useExportStatusViewModel>;
	hasCaptionsForSidecar: boolean;
	/** Timeline duration in seconds, used for the pre-export size estimate. */
	effectiveDurationSec: number;
	nvidiaCudaExportAvailable: boolean;
	experimentalNvidiaCudaExport: boolean;
	setExperimentalNvidiaCudaExport: (enabled: boolean) => void;
	handleOpenExportDropdown: () => void;
	handleExportDropdownClose: () => void;
	handleCancelExport: () => void;
	handleRetrySaveExport: () => void;
	handleStartExportFromDropdown: (action?: ExportAction) => void;
	revealExportedFile: () => void;
	exportMessage: string | null;
};

export function EditorExportMenu(props: Props) {
	const {
		t,
		exportSettings,
		exportSession,
		exportDimensions,
		exportStatus,
		hasCaptionsForSidecar,
		effectiveDurationSec,
		nvidiaCudaExportAvailable,
		experimentalNvidiaCudaExport,
		setExperimentalNvidiaCudaExport,
		handleOpenExportDropdown,
		handleExportDropdownClose,
		handleCancelExport,
		handleRetrySaveExport,
		handleStartExportFromDropdown,
		revealExportedFile,
		exportMessage,
	} = props;
	const {
		exportQuality,
		setExportQuality,
		exportEncodingMode,
		setExportEncodingMode,
		exportPipelineModel,
		mp4FrameRate,
		setMp4FrameRate,
		exportFormat,
		setExportFormat,
		gifFrameRate,
		setGifFrameRate,
		gifLoop,
		setGifLoop,
		gifSizePreset,
		setGifSizePreset,
		includeCaptionSidecar,
		setIncludeCaptionSidecar,
		showRecordingLabel,
		setShowRecordingLabel,
		alwaysAskExportLocation,
		setAlwaysAskExportLocation,
	} = exportSettings;
	const {
		isExporting,
		exportProgress,
		exportError,
		showExportDropdown,
		setShowExportDropdown,
		exportedFilePath,
		hasPendingExportSave,
		queue,
		setQueue,
		runningQueue,
		lastExportReport,
	} = exportSession;
	const { gifOutputDimensions, mp4OutputDimensions } = exportDimensions;
	const {
		isExportPreparing,
		isExportSaving,
		isRenderingAudio,
		isExportFinalSaveIndeterminate,
		isLightningExportInProgress,
		isLegacyExportInProgress,
		exportFinalizingProgress,
		exportRenderSpeedLabel,
		exportPercentLabel,
		runtimeLabel: exportRuntimeLabel,
		nativeSkipLabel: exportNativeSkipLabel,
	} = exportStatus;

	// Shown next to the "ask where to save" switch so the destination is obvious.
	const [exportDirectoryPath, setExportDirectoryPath] = useState<string | null>(null);
	const { shortcuts, isMac, isConfigOpen } = useShortcuts();
	useEffect(() => {
		if (isConfigOpen || showExportDropdown) return;
		const open = (event: KeyboardEvent) => {
			if (!isExportShortcut(event, isMac, shortcuts)) return;
			if (
				document.querySelector(
					'[aria-modal="true"],dialog[open],[role="dialog"][data-state="open"]',
				)
			)
				return;
			if (
				event.target instanceof HTMLElement &&
				(event.target.isContentEditable ||
					event.target.closest(
						'input,textarea,select,[role="textbox"],[data-recording-library]',
					))
			)
				return;
			event.preventDefault();
			handleOpenExportDropdown();
		};
		window.addEventListener("keydown", open);
		return () => window.removeEventListener("keydown", open);
	}, [isConfigOpen, showExportDropdown, isMac, shortcuts, handleOpenExportDropdown]);
	const [confirmDiscard, setConfirmDiscard] = useState(false);
	useEffect(() => {
		if (!showExportDropdown || !hasPendingExportSave) setConfirmDiscard(false);
	}, [showExportDropdown, hasPendingExportSave]);
	const estimatedSizeLabel = useMemo(() => {
		if (exportFormat !== "mp4" || effectiveDurationSec <= 0) {
			return null;
		}
		const dimensions = mp4OutputDimensions?.[exportQuality];
		if (!dimensions) {
			return null;
		}
		const bytes = estimateMp4ExportSizeBytes({
			width: dimensions.width,
			height: dimensions.height,
			frameRate: mp4FrameRate,
			quality: exportQuality,
			encodingMode: exportEncodingMode,
			durationSec: effectiveDurationSec,
		});
		return formatEstimatedExportSize(bytes) || null;
	}, [
		exportFormat,
		effectiveDurationSec,
		mp4OutputDimensions,
		exportQuality,
		mp4FrameRate,
		exportEncodingMode,
	]);
	useEffect(() => {
		if (!showExportDropdown) return;
		let cancelled = false;
		void window.electronAPI
			?.getExportDirectory?.()
			.then((result) => {
				if (!cancelled && result?.success && result.path) {
					setExportDirectoryPath(result.path);
				}
			})
			.catch(() => undefined);
		// Warm the native encoder while the dialog is open so the first export
		// does not pay for `ffmpeg -encoders` and the probe encode.
		void window.electronAPI
			?.warmNativeExport?.({ encodingMode: exportEncodingMode })
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [showExportDropdown, exportEncodingMode]);

	/**
	 * Copies the last export's summary. Performance questions ("why was this slow?")
	 * are answered by numbers from the machine that ran it, and the report lists
	 * where the seconds went and which encoder was picked.
	 */
	const copyExportReport = async () => {
		if (!lastExportReport) {
			return;
		}

		try {
			await navigator.clipboard.writeText(lastExportReport);
			toast.success(t("editor.exportStatus.reportCopied", "Export report copied"), {
				description: t(
					"editor.exportStatus.reportCopiedHint",
					"Paste it in a message: it lists where the export spent its time and which encoder ran.",
				),
			});
		} catch {
			toast.error(
				t(
					"editor.exportStatus.errorCopyFailed",
					"Couldn't copy. Select the error text and copy it manually.",
				),
			);
		}
	};

	return (
		<>
			<Popover
				open={showExportDropdown}
				onOpenChange={(open) => {
					if (open) handleOpenExportDropdown();
					else setShowExportDropdown(false);
				}}
				modal={true}
			>
				<PopoverTrigger asChild>
					<Button
						aria-keyshortcuts={isMac ? "Meta+E" : "Control+E"}
						type="button"
						className="inline-flex h-9 min-w-[104px] items-center justify-center gap-2 px-4.5"
					>
						<Download className="h-4 w-4" />
						<span className="text-sm font-semibold tracking-tight">
							{t("common.actions.export", "Export")}
						</span>
					</Button>
				</PopoverTrigger>
				<PopoverContent
					aria-label={t("common.actions.export", "Export")}
					align="end"
					sideOffset={10}
					className="w-[min(360px,calc(100vw-24px))] p-0 [overflow-wrap:anywhere]"
				>
					{isExporting ? (
						<Card className="rounded-none bg-transparent p-5 text-foreground shadow-none">
							<div className="mb-3 flex items-center justify-between gap-3">
								<div>
									<p className="text-sm font-semibold text-foreground">
										{t("editor.exportStatus.exporting", "Exporting")}
									</p>
									<p className="text-xs text-muted-foreground">
										{runningQueue.current
											? t(
													"editor.exportQueue.remaining",
													"Queue · {{count}} left",
													{ count: queue.length },
												)
											: t(
													"editor.exportStatus.renderingFile",
													"Rendering your file.",
												)}
									</p>
									{isLightningExportInProgress && exportMessage ? (
										<p className="mt-1 text-[11px] leading-relaxed text-muted-foreground/70">
											{exportMessage}
										</p>
									) : null}
									{isLegacyExportInProgress ? (
										<p className="mt-1 text-[11px] text-muted-foreground/70">
											{t(
												"editor.export.tooSlow",
												"Export too slow? Cancel and try Lightning export!",
											)}
										</p>
									) : null}
								</div>
								<Button
									type="button"
									variant="outline"
									onClick={handleCancelExport}
									className="h-8 px-3 text-xs"
								>
									{t("common.actions.cancel")}
								</Button>
							</div>
							<ProgressBar
								aria-label={t("editor.exportStatus.exporting", "Exporting")}
								isIndeterminate={
									isExportPreparing ||
									isExportSaving ||
									isExportFinalSaveIndeterminate
								}
								value={Math.min(
									isRenderingAudio
										? (exportProgress?.audioProgress ?? 0) * 100
										: (exportFinalizingProgress ??
												exportProgress?.percentage ??
												8),
									100,
								)}
							>
								<ProgressBar.Track>
									<ProgressBar.Fill />
								</ProgressBar.Track>
							</ProgressBar>
							<p className="mt-2 text-xs text-muted-foreground">
								{exportPercentLabel}
							</p>
							{isRenderingAudio ? (
								<p className="mt-1 text-[11px] text-muted-foreground/70">
									{t(
										"editor.export.processingAudioEdits",
										"Processing audio with speed/overlay edits",
									)}
								</p>
							) : exportRenderSpeedLabel ? (
								<p className="mt-1 text-[11px] text-muted-foreground/70">
									{exportRenderSpeedLabel}
								</p>
							) : null}
							{exportRuntimeLabel ? (
								<p className="mt-1 text-[11px] text-muted-foreground/70">
									{t("editor.export.pathLabel", "Path: {{path}}", {
										path: exportRuntimeLabel,
									})}
								</p>
							) : null}
							{exportNativeSkipLabel ? (
								<p className="mt-1 text-[11px] text-amber-500/80">
									{exportNativeSkipLabel}
								</p>
							) : null}
						</Card>
					) : exportError ? (
						<Card className="max-h-[80vh] overflow-y-auto rounded-none bg-transparent p-5 text-foreground shadow-none">
							<p className="text-sm font-semibold text-foreground">
								{t("editor.exportStatus.issue", "Export issue")}
							</p>
							{exportRuntimeLabel ? (
								<p className="mt-1 text-[11px] text-muted-foreground/70">
									{t("editor.export.pathLabel", "Path: {{path}}", {
										path: exportRuntimeLabel,
									})}
								</p>
							) : null}
							<p className="mt-1 select-text whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
								{exportError}
							</p>
							<div className="mt-4 flex flex-wrap gap-2">
								<Button
									type="button"
									variant="outline"
									className="h-8 text-xs"
									onClick={async () => {
										try {
											await navigator.clipboard.writeText(exportError);
											toast.success(
												t(
													"editor.exportStatus.errorCopied",
													"Error copied",
												),
											);
										} catch {
											toast.error(
												t(
													"editor.exportStatus.errorCopyFailed",
													"Couldn't copy. Select the error text and copy it manually.",
												),
											);
										}
									}}
								>
									{t("editor.exportStatus.copyError", "Copy error")}
								</Button>
								{lastExportReport ? (
									<Button
										type="button"
										variant="outline"
										className="h-8 text-xs"
										onClick={() => void copyExportReport()}
									>
										{t("editor.exportStatus.copyReport", "Copy export report")}
									</Button>
								) : null}
								{hasPendingExportSave ? (
									<Button
										type="button"
										onClick={() => {
											setConfirmDiscard(false);
											handleRetrySaveExport();
										}}
										className="h-8 flex-1 text-xs"
									>
										{t("editor.actions.saveAgain", "Save Again")}
									</Button>
								) : null}
								<Button
									type="button"
									variant="outline"
									onClick={handleExportDropdownClose}
									className="h-8 flex-1 text-xs"
								>
									{t("common.actions.close", "Close")}
								</Button>
							</div>
							{hasPendingExportSave && (
								<div className="mt-3 space-y-2">
									<p className="text-xs text-muted-foreground" role="status">
										{confirmDiscard
											? t(
													"editor.exportQueue.discardWarning",
													"Discarding this file requires rendering it again.",
												)
											: t(
													"editor.exportQueue.keep",
													"Close this panel and reopen Export to save again before leaving the editor.",
												)}
									</p>
									<Button
										type="button"
										variant="outline"
										className="h-8 w-full text-xs text-danger"
										onClick={() => {
											if (!confirmDiscard) return setConfirmDiscard(true);
											exportSession.discardPendingExport();
											setConfirmDiscard(false);
										}}
									>
										{confirmDiscard
											? t(
													"editor.exportQueue.confirmDiscard",
													"Confirm discard",
												)
											: t(
													"editor.exportQueue.discard",
													"Discard unsaved export",
												)}
									</Button>
								</div>
							)}
						</Card>
					) : exportedFilePath ? (
						<Card className="rounded-none bg-transparent p-5 text-foreground shadow-none">
							<p className="text-sm font-semibold text-foreground">
								{t("editor.exportStatus.complete", "Export complete")}
							</p>
							<p className="mt-1 text-xs text-muted-foreground">
								{t(
									"editor.exportStatus.savedSuccessfully",
									"Your file was saved successfully.",
								)}
							</p>
							{exportRuntimeLabel ? (
								<p className="mt-1 text-[11px] text-muted-foreground/70">
									{t("editor.export.pathLabel", "Path: {{path}}", {
										path: exportRuntimeLabel,
									})}
								</p>
							) : null}
							<p
								dir="auto"
								className="mt-3 truncate text-xs text-muted-foreground/70"
								title={exportedFilePath}
							>
								{exportedFilePath.split(/[\\/]/).pop()}
							</p>
							<div className="mt-4 flex flex-wrap gap-2">
								<Button
									type="button"
									onClick={revealExportedFile}
									className="h-8 flex-1 text-xs"
								>
									{t("editor.actions.showInFolder", "Show In Folder")}
								</Button>
								{lastExportReport ? (
									<Button
										type="button"
										variant="outline"
										className="h-8 text-xs"
										onClick={() => void copyExportReport()}
									>
										{t("editor.exportStatus.copyReport", "Copy export report")}
									</Button>
								) : null}
								<Button
									type="button"
									variant="outline"
									onClick={handleExportDropdownClose}
									className="h-8 flex-1 text-xs"
								>
									{t("editor.cloud.done")}
								</Button>
							</div>
						</Card>
					) : (
						<ExportSettingsMenu
							exportFormat={exportFormat}
							onExportFormatChange={setExportFormat}
							exportEncodingMode={exportEncodingMode}
							onExportEncodingModeChange={setExportEncodingMode}
							mp4FrameRate={mp4FrameRate}
							onMp4FrameRateChange={setMp4FrameRate}
							exportPipelineModel={exportPipelineModel}
							experimentalNvidiaCudaExport={
								experimentalNvidiaCudaExport && nvidiaCudaExportAvailable
							}
							onExperimentalNvidiaCudaExportChange={setExperimentalNvidiaCudaExport}
							nvidiaCudaExportAvailable={nvidiaCudaExportAvailable}
							exportQuality={exportQuality}
							onExportQualityChange={setExportQuality}
							gifFrameRate={gifFrameRate}
							onGifFrameRateChange={setGifFrameRate}
							gifLoop={gifLoop}
							onGifLoopChange={setGifLoop}
							gifSizePreset={gifSizePreset}
							onGifSizePresetChange={setGifSizePreset}
							showCaptionSidecarOption={
								hasCaptionsForSidecar && exportFormat === "mp4"
							}
							includeCaptionSidecar={includeCaptionSidecar}
							onIncludeCaptionSidecarChange={setIncludeCaptionSidecar}
							showRecordingLabel={showRecordingLabel}
							onShowRecordingLabelChange={setShowRecordingLabel}
							alwaysAskExportLocation={alwaysAskExportLocation}
							onAlwaysAskExportLocationChange={setAlwaysAskExportLocation}
							exportDirectoryPath={exportDirectoryPath}
							estimatedSizeLabel={estimatedSizeLabel}
							mp4OutputDimensions={mp4OutputDimensions}
							gifOutputDimensions={gifOutputDimensions}
							queueControls={
								<section className="space-y-2 border-t border-divider pt-3">
									<div className="flex items-center justify-between gap-2">
										<span className="text-xs font-medium">
											{t("editor.exportQueue.title", "Export queue")} (
											{queue.length}/{MAX_EXPORT_VARIANTS})
										</span>
										<Button
											size="sm"
											variant="outline"
											type="button"
											disabled={queue.length >= MAX_EXPORT_VARIANTS}
											onClick={() => handleStartExportFromDropdown("add")}
										>
											{t("editor.exportQueue.add", "Add settings")}
										</Button>
									</div>
									{exportSession.queueStorageError && (
										<p role="alert" className="text-xs text-danger">
											{t(
												"editor.exportQueue.storageError",
												"Could not update the saved queue. Check your settings before the next run.",
											)}
										</p>
									)}
									{queue.length > 0 && (
										<>
											<p className="text-xs text-muted-foreground">
												{exportSession.queueHasSavedId
													? t(
															"editor.exportQueue.recovery",
															"After restart, run the queue manually and choose where to save each file. Rendering starts from the beginning.",
														)
													: t(
															"editor.exportQueue.temporary",
															"This queue is temporary until the project has a saved ID.",
														)}
											</p>
											<p className="text-xs text-muted-foreground">
												{t(
													"editor.exportQueue.hint",
													"Exports this project with each saved setting. Editing pauses the queue after the current file.",
												)}
											</p>
											{queue.map((job, index) => (
												<div
													key={JSON.stringify(job)}
													className="flex items-center justify-between gap-1 text-xs"
												>
													<span>
														{index + 1}.{" "}
														{job.format === "mp4"
															? `MP4 · ${t(`settings.export.quality.${{ medium: "low", good: "medium", high: "high", source: "original" }[job.quality ?? "good"]}`)} · ${job.mp4FrameRate} fps · ${t(`settings.export.encoding.${job.encodingMode}`)}`
															: `GIF · ${job.gifConfig?.width}×${job.gifConfig?.height} · ${job.gifConfig?.frameRate} fps`}
													</span>
													<Button
														type="button"
														size="sm"
														variant="ghost"
														aria-label={t(
															"editor.exportQueue.remove",
															"Remove item {{number}}",
															{ number: index + 1 },
														)}
														onClick={() =>
															setQueue((items) =>
																items.filter(
																	(item) => item !== job,
																),
															)
														}
													>
														×
													</Button>
												</div>
											))}
											<Button
												type="button"
												className="w-full"
												variant="outline"
												onClick={() => handleStartExportFromDropdown("run")}
											>
												{t("editor.exportQueue.run", "Run queue")}
											</Button>
										</>
									)}
								</section>
							}
							onExport={() => handleStartExportFromDropdown()}
							className="max-h-[min(80vh,640px)] rounded-none bg-transparent p-5 shadow-none"
						/>
					)}
				</PopoverContent>
			</Popover>
		</>
	);
}
