import { useCallback, useRef } from "react";
import { toast } from "@/components/ui/toast";
import { useI18n, useScopedT } from "@/contexts/I18nContext";
import { estimateMp4DiskSpace, formatBytesForMessage } from "@/lib/diskSpace";
import { checkCaptureDiskSpace } from "@/lib/diskSpaceGuard";
import { getMp4ExportBitrate } from "@/lib/exporter/exportBitrate";
import {
	BLACK_FRAME_LUMA_THRESHOLD,
	describePipelineFallbackMessage,
	shouldFallBackToLegacyPipeline,
	shouldRemountPreviewAfterExport,
	shouldRetryExportForBlackFrames,
} from "@/lib/exporter/exportFallback";
import { formatExportReport } from "@/lib/exporter/exportReport";
import { DEFAULT_MP4_CODEC } from "@/lib/exporter/mp4Support";
import type { ExportPipelineModel, ExportSettings } from "@/lib/exporter/types";
import { buildRecordingLabelText } from "@/utils/recordingLabelUtils";
import { getRawLibraryNameOverride } from "../dashboard/useRawLibrary";
import { calculateMp4ExportDimensions, capMp4ShareDimensions } from "../exportDimensions";
import { resolveMp4ExportRouting } from "../mp4ExportRouting";
import { resolveMp4ExportSettings } from "../mp4ExportSettings";
import { createSmokeExportProgressSampler } from "../smokeExportProgress";
import { getTimelineDurationMs } from "../types";
import { buildExportRenderOptions } from "./buildExportRenderOptions";
import { recordExportHistory } from "./exportHistory";
import {
	type PendingExportSave,
	saveExportBlob,
	streamExportBlobToTempFile,
	writeSmokeExportReport,
} from "./exportPersistence";
import {
	type ExportRunnerInput,
	showExportErrorToast,
	useExportSuccessToast,
} from "./exportRunnerSupport";

export function useExportRunner(input: ExportRunnerInput) {
	const t = useScopedT("editor");
	const { locale } = useI18n();
	const inputRef = useRef(input);
	inputRef.current = input;
	const showExportSuccessToast = useExportSuccessToast();

	const handleExport = useCallback(
		async (
			settings: ExportSettings,
			options?: { destination?: "download" | "share" },
		): Promise<string | undefined> => {
			const {
				videoPath,
				videoPlaybackRef,
				appearance,
				timeline,
				exportSettings,
				exportSession,
				audio,
				smokeExportConfig,
				effectiveSpeedRegions,
				effectiveZoomRegions,
				effectiveCursorTelemetry,
				effectiveShowCursor,
				ensureSupportedMp4SourceDimensions,
				captionSidecarPayload,
				experimentalNvidiaCudaExport,
				nvidiaCudaExportAvailable,
				remountPreview,
			} = inputRef.current;
			const { shadowIntensity, padding } = appearance;
			const { audioRegions, clipRegions, selectedClipId } = timeline;
			const {
				exportQuality,
				exportEncodingMode,
				exportBackendPreference,
				exportPipelineModel,
				mp4FrameRate,
			} = exportSettings;
			const {
				setIsExporting,
				setExportProgress,
				setExportError,
				setShowExportDropdown,
				setExportedFilePath,
				setLastExportReport,
				setHasPendingExportSave,
				exporterRef,
				pendingExportSaveRef,
				clearPendingExportSave,
				markExportAsSaving,
				exportRunActiveRef,
				exportRunIdRef,
				cancelledExportRunIdRef,
			} = exportSession;
			if (exportRunActiveRef.current) return;
			if (!videoPath) {
				toast.error(t("export.noVideoLoaded", "No video loaded"));
				return;
			}

			const video = videoPlaybackRef.current?.video;
			if (!video) {
				toast.error(t("export.videoNotReady", "Video not ready"));
				return;
			}

			// Clip name + recording date/time burned into frames, when enabled.
			const recordingLabelEnabled =
				smokeExportConfig.enabled && smokeExportConfig.label !== undefined
					? smokeExportConfig.label
					: settings.showRecordingLabel;
			const recordingLabelText =
				recordingLabelEnabled && videoPath
					? buildRecordingLabelText({
							pathOrName: videoPath,
							nameOverride: getRawLibraryNameOverride(videoPath),
							locale,
						})
					: undefined;

			// Windows taskbar progress, throttled: the bar only needs a few updates
			// per second and each one is an IPC round trip.
			let lastTaskbarUpdateMs = 0;
			const reportTaskbarProgress = (percentage: number) => {
				if (smokeExportConfig.enabled || !Number.isFinite(percentage)) return;
				const nowMs = performance.now();
				if (nowMs - lastTaskbarUpdateMs < 250) return;
				lastTaskbarUpdateMs = nowMs;
				void window.electronAPI
					?.setExportProgress?.(Math.min(1, Math.max(0, percentage / 100)))
					.catch(() => undefined);
			};

			const exportRunId = exportRunIdRef.current + 1;
			exportRunActiveRef.current = true;
			exportRunIdRef.current = exportRunId;
			cancelledExportRunIdRef.current = null;
			const exportWasCancelled = () => exportRunIdRef.current !== exportRunId;

			/**
			 * Stores a plain-text export summary for the "copy report" action.
			 *
			 * The version is read from the packaged app, so a report is never matched
			 * against the wrong build; when it cannot be read the report is still useful
			 * without it.
			 */
			const rememberExportReport = (
				input: Omit<Parameters<typeof formatExportReport>[0], "appVersion">,
			) => {
				void Promise.resolve(window.electronAPI?.getAppVersion?.())
					.catch(() => undefined)
					.then((appVersion) => {
						setLastExportReport(
							formatExportReport({
								...input,
								appVersion: typeof appVersion === "string" ? appVersion : undefined,
							}),
						);
					});
			};
			const exportWasExplicitlyCancelled = () =>
				cancelledExportRunIdRef.current === exportRunId;
			const discardCancelledTemp = async (tempPath: string | null | undefined) => {
				if (!tempPath) return;
				await window.electronAPI.discardExportedTemp?.(tempPath).catch(() => undefined);
			};

			setIsExporting(true);
			setExportProgress(null);
			setExportError(null);

			let smokeExportStartedAt: number | null = null;
			let keepExportDialogOpen = false;
			let restoreTime: number | undefined;
			let wasPlaying = false;
			// The pipeline the preview is currently using. It is replaced by the
			// routed model as soon as the export routing is resolved, and by
			// "legacy" when the automatic downgrade kicks in - so the remount
			// decision and the smoke report always read the same value.
			let exportedPipelineModel: ExportPipelineModel = exportPipelineModel;

			try {
				let exportSaveDirectory: string | null = null;
				if (
					options?.destination !== "share" &&
					settings.alwaysAskExportLocation !== true &&
					!smokeExportConfig.enabled &&
					window.electronAPI?.getExportDirectory
				) {
					const exportDirectoryResult = await window.electronAPI.getExportDirectory();
					if (exportWasCancelled()) return;
					if (exportDirectoryResult?.success && exportDirectoryResult.path) {
						exportSaveDirectory = exportDirectoryResult.path;
					}
				}

				// Rendering writes to the working directory even when the source recording
				// and final destination are on different volumes.
				const tempSpace = await checkCaptureDiskSpace(undefined, "export-temp");
				if (exportWasCancelled()) return;
				const outputFile = smokeExportConfig.enabled ? smokeExportConfig.outputPath : null;
				const outputSpace =
					tempSpace.verdict !== "insufficient" && (outputFile || exportSaveDirectory)
						? await checkCaptureDiskSpace(
								outputFile || exportSaveDirectory || undefined,
								outputFile ? "output-file" : undefined,
							)
						: null;
				if (exportWasCancelled()) return;
				const diskSpace = tempSpace.verdict === "insufficient" ? tempSpace : outputSpace;
				const locationLabel = (temporary: boolean, path?: string) => {
					const label = temporary
						? t("export.tempFolder", "Temporary export folder")
						: t("export.outputFolder", "Export destination");
					return path ? `${label} (${path})` : label;
				};
				if (diskSpace?.verdict === "insufficient") {
					const location = locationLabel(diskSpace === tempSpace, diskSpace.path);
					const message = diskSpace.workingFolderUnavailable
						? t(
								"export.workingFolderUnavailable",
								"{{location}} is unavailable. Reconnect the drive or choose a working folder in Settings > Files.",
								{ location },
							)
						: t(
								"export.notEnoughSpaceAt",
								"{{location}} has only {{size}} free. Free some space and try again.",
								{
									location,
									size: formatBytesForMessage(diskSpace.availableBytes ?? 0),
								},
							);
					setExportError(message);
					showExportErrorToast(message);
					keepExportDialogOpen = options?.destination !== "share";
					if (smokeExportConfig.enabled) {
						await writeSmokeExportReport(smokeExportConfig.outputPath, {
							success: false,
							phase: "preflight",
							format: settings.format,
							availableBytes: diskSpace.availableBytes,
							error: message,
						});
						window.close();
					}
					return;
				}

				if (
					inputRef.current.videoPath !== videoPath ||
					videoPlaybackRef.current?.video !== video
				) {
					return;
				}
				clearPendingExportSave();
				smokeExportStartedAt = smokeExportConfig.enabled ? performance.now() : null;
				restoreTime = video.currentTime;
				wasPlaying = inputRef.current.isPlaying;
				if (wasPlaying) {
					videoPlaybackRef.current?.pause();
				}

				// Get preview CONTAINER dimensions for scaling
				const playbackRef = videoPlaybackRef.current;
				const containerElement = playbackRef?.containerRef?.current;
				const previewWidth = containerElement?.clientWidth || 1920;
				const previewHeight = containerElement?.clientHeight || 1080;
				const effectiveShadowIntensity =
					smokeExportConfig.enabled && smokeExportConfig.shadowIntensity !== undefined
						? smokeExportConfig.shadowIntensity
						: shadowIntensity;
				const smokeProgressSampler = createSmokeExportProgressSampler({
					enabled: smokeExportConfig.enabled,
					startedAtMs: smokeExportStartedAt,
				});
				const smokeProgressSamples = smokeProgressSampler.samples;
				const recordSmokeProgress = smokeProgressSampler.record;

				if (settings.format === "gif" && settings.gifConfig) {
					// GIF Export
					const { GifExporter } = await import("@/lib/exporter/gifExporter");
					if (exportWasCancelled()) return;
					const gifExporter = new GifExporter({
						videoUrl: videoPath,
						width: settings.gifConfig.width,
						height: settings.gifConfig.height,
						frameRate: settings.gifConfig.frameRate,
						loop: settings.gifConfig.loop,
						sizePreset: settings.gifConfig.sizePreset,
						...buildExportRenderOptions({
							appearance,
							timeline,
							effectiveSpeedRegions,
							effectiveZoomRegions,
							effectiveCursorTelemetry,
							effectiveShowCursor,
							previewWidth,
							previewHeight,
							shadowIntensity: effectiveShadowIntensity,
							recordingLabelText,
							onProgress: (progress) => {
								if (exportWasCancelled()) return;
								recordSmokeProgress(progress);
								reportTaskbarProgress(progress.percentage);
								setExportProgress(progress);
							},
						}),
						videoPadding: padding,
						maxDecodeQueue: smokeExportConfig.maxDecodeQueue,
						maxPendingFrames: smokeExportConfig.maxPendingFrames,
					});

					exporterRef.current = gifExporter;
					const result = await gifExporter.export();
					if (exportWasCancelled()) return;

					if (result.success && result.blob) {
						// A GIF is exported by the same kind of work as an MP4, so it gets
						// the same report: without it, "the GIF took forever" is a feeling
						// rather than a number.
						rememberExportReport({
							format: "gif",
							width: settings.gifConfig.width,
							height: settings.gifConfig.height,
							frameRate: settings.gifConfig.frameRate,
							durationSec: result.metrics?.effectiveDurationSec,
							metrics: result.metrics,
							retriedForBlackFrames: false,
						});

						const timestamp = Date.now();
						const fileName = `export-${timestamp}.gif`;
						if (options?.destination === "share") {
							const tempPath = await streamExportBlobToTempFile(result.blob, "gif");
							if (exportWasCancelled()) {
								await discardCancelledTemp(tempPath);
								return;
							}
							if (!tempPath)
								throw new Error(
									t(
										"export.shareGifFailed",
										"Could not prepare the GIF for sharing.",
									),
								);
							return tempPath;
						}
						markExportAsSaving();

						const { saveResult, pendingSave } = await saveExportBlob(
							result.blob,
							fileName,
							smokeExportConfig.enabled ? smokeExportConfig.outputPath : null,
						);
						if (exportWasCancelled()) {
							await discardCancelledTemp(pendingSave.tempFilePath);
							return;
						}

						if (saveResult.canceled) {
							pendingExportSaveRef.current = pendingSave;
							setHasPendingExportSave(true);
							setExportError(
								t(
									"export.saveCanceledPendingSave",
									"Save dialog canceled. Click Save Again to save without re-rendering.",
								),
							);
							toast.info(
								t(
									"export.saveCanceledRetry",
									"Save canceled. You can save again without re-exporting.",
								),
							);
							keepExportDialogOpen = true;
						} else if (saveResult.success && saveResult.path) {
							if (smokeExportStartedAt !== null) {
								console.log(
									`[smoke-export] Completed in ${Math.round(performance.now() - smokeExportStartedAt)}ms (${saveResult.path})`,
								);
							}
							showExportSuccessToast(saveResult.path);
							// The retry above only helps when the legacy renderer can draw.
							// When even that produced black frames the file has no picture,
							// and saying so beats a silent success message.
							if (
								typeof result.metrics?.sampledLuma === "number" &&
								result.metrics.sampledLuma <= BLACK_FRAME_LUMA_THRESHOLD
							) {
								toast.warning(
									t(
										"export.blackFramesTitle",
										"The exported video came out black",
									),
									{
										description: t(
											"export.blackFramesHint",
											"This machine could not render any frame, so the file has no picture. Try exporting again after updating your graphics driver, or from a machine with working hardware acceleration.",
										),
									},
								);
							}
							setExportedFilePath(saveResult.path);
							recordExportHistory({
								path: saveResult.path,
								name: fileName,
								format: settings.format === "gif" ? "gif" : "mp4",
							});
							// Ping the user when the app is not in front: long exports are
							// usually started and then left alone.
							if (!smokeExportConfig.enabled && !document.hasFocus()) {
								void window.electronAPI
									?.notifyExportComplete?.({
										title: t("export.completeTitle", "Export complete"),
										body: t("export.completeBody", "{{name}} is ready.", {
											name: fileName,
										}),
										filePath: saveResult.path,
									})
									.catch(() => undefined);
							}
							if (smokeExportConfig.enabled) {
								window.close();
								return;
							}
						} else {
							setExportError(
								saveResult.message ||
									t("export.failedToSaveGif", "Failed to save GIF"),
							);
							toast.error(
								saveResult.message ||
									t("export.failedToSaveGif", "Failed to save GIF"),
							);
							if (smokeExportConfig.enabled) {
								window.close();
								return;
							}
						}
					} else {
						setExportError(
							result.error || t("export.gifExportFailed", "GIF export failed"),
						);
						toast.error(
							result.error || t("export.gifExportFailed", "GIF export failed"),
						);
						if (smokeExportConfig.enabled) {
							window.close();
							return;
						}
					}
				} else {
					// MP4 Export
					const { quality, encodingMode, selectedMp4FrameRate } =
						resolveMp4ExportSettings({
							smokeExportConfig: {
								enabled: smokeExportConfig.enabled,
								quality: smokeExportConfig.quality,
								encodingMode: smokeExportConfig.encodingMode,
								fps: smokeExportConfig.fps,
							},
							settings,
							exportQuality,
							exportEncodingMode,
							mp4FrameRate,
						});
					const {
						pipelineModel,
						useExperimentalNativeExport,
						useExperimentalNvidiaCudaExport,
						backendPreference,
					} = resolveMp4ExportRouting({
						smokeExportConfig: {
							enabled: smokeExportConfig.enabled,
							pipelineModel: smokeExportConfig.pipelineModel,
							useNativeExport: smokeExportConfig.useNativeExport,
							backendPreference: smokeExportConfig.backendPreference,
						},
						settings,
						exportPipelineModel,
						exportBackendPreference,
						experimentalNvidiaCudaExport,
						nvidiaCudaExportAvailable,
					});
					exportedPipelineModel = pipelineModel;
					const supportedSourceDimensions = await ensureSupportedMp4SourceDimensions(
						selectedMp4FrameRate,
						{
							capTo1080p: options?.destination === "share",
						},
					);
					if (exportWasCancelled()) return;
					const requestedDimensions = calculateMp4ExportDimensions(
						supportedSourceDimensions.width,
						supportedSourceDimensions.height,
						quality,
					);
					const { width: exportWidth, height: exportHeight } =
						options?.destination === "share"
							? capMp4ShareDimensions(
									requestedDimensions.width,
									requestedDimensions.height,
								)
							: requestedDimensions;
					const bitrate = getMp4ExportBitrate({
						width: exportWidth,
						height: exportHeight,
						frameRate: selectedMp4FrameRate,
						quality,
						encodingMode,
						useModernNativeStaticLayout: useExperimentalNativeExport,
					});
					const allowSourceVideoCopy =
						quality === "source" && options?.destination !== "share";
					const durationSec =
						getTimelineDurationMs(clipRegions ?? [], video.duration * 1000) / 1000;
					const estimate = estimateMp4DiskSpace(
						durationSec,
						bitrate,
						(audioRegions?.length ?? 0) > 0,
					);
					// A stream copy retains the input bitrate, which can be far below the encoding target.
					if (estimate) {
						for (const [temporary, space, estimatedBytes] of [
							[true, tempSpace, estimate.tempBytes],
							[false, outputSpace, estimate.outputBytes],
						] as const) {
							if (
								space?.availableBytes != null &&
								space.availableBytes < estimatedBytes
							) {
								const mayCopy = allowSourceVideoCopy && useExperimentalNativeExport;
								toast.warning(
									t(
										mayCopy
											? "export.estimatedSpaceIfEncoding"
											: "export.estimatedSpaceWarning",
										mayCopy
											? "{{location}} has {{free}} free. If the video needs re-encoding, allow about {{estimated}}."
											: "{{location}} has {{free}} free. Encoding this timeline may need {{estimated}}.",
										{
											location: locationLabel(temporary, space.path),
											free: formatBytesForMessage(space.availableBytes),
											estimated: formatBytesForMessage(estimatedBytes),
										},
									),
								);
								break;
							}
						}
					}
					const sourceAudioTrackSettingsForExport =
						selectedClipId !== null
							? audio.selectedClipSourceAudioTrackSettings
							: audio.activeSourceAudioTrackSettings;

					const exporterConfig = {
						allowSourceVideoCopy,
						videoUrl: videoPath,
						width: exportWidth,
						height: exportHeight,
						frameRate: selectedMp4FrameRate,
						bitrate,
						codec: DEFAULT_MP4_CODEC,
						encodingMode,
						preferredEncoderPath: supportedSourceDimensions.encoderPath,
						preferredRenderBackend: smokeExportConfig.renderBackend,
						experimentalNativeExport: useExperimentalNativeExport,
						experimentalNvidiaCudaExport: useExperimentalNvidiaCudaExport,
						maxEncodeQueue: smokeExportConfig.maxEncodeQueue,
						maxDecodeQueue: smokeExportConfig.maxDecodeQueue,
						maxPendingFrames: smokeExportConfig.maxPendingFrames,
						...buildExportRenderOptions({
							appearance,
							timeline,
							effectiveSpeedRegions,
							effectiveZoomRegions,
							effectiveCursorTelemetry,
							effectiveShowCursor,
							previewWidth,
							previewHeight,
							shadowIntensity: effectiveShadowIntensity,
							recordingLabelText,
							onProgress: (progress) => {
								if (exportWasCancelled()) return;
								recordSmokeProgress(progress);
								reportTaskbarProgress(progress.percentage);
								setExportProgress(progress);
							},
						}),
						audioRegions,
						clipRegions,
						sourceAudioFallbackPaths: audio.sourceAudioFallbackPaths,
						sourceAudioFallbackStartDelayMsByPath:
							audio.sourceAudioFallbackStartDelayMsByPath,
						sourceAudioTrackSettings: sourceAudioTrackSettingsForExport,
					};

					const createMp4Exporter = async (model: ExportPipelineModel) => {
						if (model === "modern") {
							if (smokeExportConfig.forceModernRendererFailure) {
								// `smokeFailRenderer=1`: the same error a machine without a
								// usable WebGL/WebGPU backend produces, so the automatic
								// downgrade can be tested end to end.
								throw new Error(
									"No supported Pixi modern renderer was available. Attempted: webgpu: CanvasRenderer is not yet implemented (after 0ms)",
								);
							}
							const { ModernVideoExporter } = await import(
								"@/lib/exporter/modernVideoExporter"
							);
							return new ModernVideoExporter({
								...exporterConfig,
								backendPreference,
							});
						}
						const { VideoExporter } = await import("@/lib/exporter/videoExporter");
						return new VideoExporter(exporterConfig);
					};

					// The modern renderer throws when no WebGL/WebGPU backend comes up.
					// That is a machine limitation, not a broken project, so the export
					// is retried once on the legacy pipeline and the user is told why the
					// result took longer. Every other failure keeps failing loudly.
					let activePipelineModel: ExportPipelineModel = pipelineModel;
					let fellBackToLegacy = false;
					const runMp4Export = async (): Promise<Awaited<
						ReturnType<Awaited<ReturnType<typeof createMp4Exporter>>["export"]>
					> | null> => {
						try {
							const exporter = await createMp4Exporter(activePipelineModel);
							if (exportWasCancelled()) return null;
							exporterRef.current = exporter;
							const result = await exporter.export();
							if (exportWasCancelled()) return result;

							// Keep a plain-text summary of this run so the user can paste real
							// numbers (where the seconds went, which encoder ran) instead of
							// describing what felt slow. The version is read from the packaged
							// app so a report is never matched against the wrong build.
							rememberExportReport({
								format: "mp4",
								pipelineModel: activePipelineModel,
								frameRate: mp4FrameRate,
								durationSec: result.metrics?.effectiveDurationSec,
								metrics: result.metrics,
								retriedForBlackFrames: fellBackToLegacy,
							});

							// A renderer can also fail *inside* the export and report it as a
							// failed result rather than throwing: Pixi's batch flush threw on
							// a destroyed texture ("Cannot read properties of null (reading
							// 'alphaMode')") on Windows, and its bind group threw on
							// "Cannot read properties of undefined (reading '_resourceType')"
							// on a Fedora/Linux WebGPU run. Both are renderer breakages the
							// legacy pipeline survives, so they get the same single retry as
							// an initialisation failure instead of being handed to the user.
							if (
								!result.success &&
								shouldFallBackToLegacyPipeline({
									pipelineModel: activePipelineModel,
									alreadyFellBack: fellBackToLegacy,
									errorMessage: result.error ?? "",
								})
							) {
								fellBackToLegacy = true;
								activePipelineModel = "legacy";
								exportedPipelineModel = "legacy";
								exporterRef.current = null;
								console.warn(
									"[VideoExporter] The GPU renderer failed mid-export; retrying this export on the legacy pipeline.",
									result.error,
								);
								const renderFallbackCopy = describePipelineFallbackMessage({
									title: t(
										"export.gpuFallbackTitle",
										"Exporting without GPU acceleration",
									),
									hint: t(
										"export.gpuFallbackHint",
										"Hardware rendering is unavailable on this machine, so frames are rendered on the processor. The export still finishes, just more slowly.",
									),
								});
								toast.info(renderFallbackCopy.title, {
									description: renderFallbackCopy.hint,
								});
								setExportProgress(null);
								return runMp4Export();
							}

							// A renderer that ran but produced only black frames yields a
							// playable file nobody can use. Retry once on the legacy pipeline,
							// exactly like an initialisation failure, and fall through to the
							// warning below when that is black too.
							if (
								shouldRetryExportForBlackFrames({
									pipelineModel: activePipelineModel,
									alreadyFellBack: fellBackToLegacy,
									sampledLuma: result.metrics?.sampledLuma,
								})
							) {
								await discardCancelledTemp(result.tempFilePath);
								if (exportWasCancelled()) return null;
								fellBackToLegacy = true;
								activePipelineModel = "legacy";
								exportedPipelineModel = "legacy";
								exporterRef.current = null;
								console.warn(
									"[VideoExporter] The renderer produced black frames; retrying this export on the legacy pipeline.",
								);
								const blackCopy = describePipelineFallbackMessage({
									title: t(
										"export.gpuFallbackTitle",
										"Exporting without GPU acceleration",
									),
									hint: t(
										"export.gpuFallbackHint",
										"Hardware rendering is unavailable on this machine, so frames are rendered on the processor. The export still finishes, just more slowly.",
									),
								});
								toast.info(blackCopy.title, { description: blackCopy.hint });
								setExportProgress(null);
								return runMp4Export();
							}

							return result;
						} catch (error) {
							if (exportWasCancelled()) return null;
							const errorMessage =
								error instanceof Error ? error.message : String(error);
							if (
								!shouldFallBackToLegacyPipeline({
									pipelineModel: activePipelineModel,
									alreadyFellBack: fellBackToLegacy,
									errorMessage,
								})
							) {
								throw error;
							}

							fellBackToLegacy = true;
							activePipelineModel = "legacy";
							exportedPipelineModel = "legacy";
							exporterRef.current = null;
							console.warn(
								"[VideoExporter] Hardware rendering is unavailable; retrying this export on the legacy pipeline.",
								error,
							);
							const fallbackCopy = describePipelineFallbackMessage({
								title: t(
									"export.gpuFallbackTitle",
									"Exporting without GPU acceleration",
								),
								hint: t(
									"export.gpuFallbackHint",
									"Hardware rendering is unavailable on this machine, so frames are rendered on the processor. The export still finishes, just more slowly.",
								),
							});
							toast.info(fallbackCopy.title, { description: fallbackCopy.hint });
							setExportProgress(null);
							return runMp4Export();
						}
					};

					const result = await runMp4Export();
					if (!result) return;
					if (exportWasCancelled()) {
						// A cancelled run can still finish with a temp MP4 on disk. Discard
						// it here, otherwise the file stays in %TEMP% forever.
						await discardCancelledTemp(result.tempFilePath);
						return;
					}
					const smokeExportElapsedMs =
						smokeExportStartedAt !== null
							? Math.round(performance.now() - smokeExportStartedAt)
							: undefined;

					if (result.success && (result.blob || result.tempFilePath)) {
						const timestamp = Date.now();
						const fileName = `export-${timestamp}.mp4`;
						if (options?.destination === "share") {
							if (result.tempFilePath) return result.tempFilePath;
							if (result.blob) {
								const tempPath = await streamExportBlobToTempFile(
									result.blob,
									"mp4",
								);
								if (exportWasCancelled()) {
									await discardCancelledTemp(tempPath);
									return;
								}
								if (tempPath) return tempPath;
							}
							throw new Error(
								t(
									"export.shareVideoFailed",
									"Could not prepare the video for sharing.",
								),
							);
						}
						const sidecarForThisExport =
							settings.includeCaptionSidecar && captionSidecarPayload
								? captionSidecarPayload
								: undefined;
						markExportAsSaving();

						let saveResult: {
							success: boolean;
							path?: string;
							message?: string;
							canceled?: boolean;
						};
						let pendingOnCancel: PendingExportSave;

						if (result.tempFilePath) {
							// Preferred path: main process already holds the finished MP4 on
							// disk, so we just ask it to move the temp file into place. This
							// avoids ever allocating a multi-GiB ArrayBuffer in the renderer.
							saveResult = await window.electronAPI.finalizeExportedVideo({
								tempPath: result.tempFilePath,
								fileName,
								outputPath:
									smokeExportConfig.enabled && smokeExportConfig.outputPath
										? smokeExportConfig.outputPath
										: null,
								saveDirectory: smokeExportConfig.enabled
									? null
									: exportSaveDirectory,
								captionSidecar: sidecarForThisExport,
							});
							if (exportWasCancelled()) {
								await discardCancelledTemp(result.tempFilePath);
								return;
							}
							pendingOnCancel = {
								fileName,
								tempFilePath: result.tempFilePath,
								captionSidecar: sidecarForThisExport,
							};
						} else if (result.blob) {
							// Legacy fallback: some export paths still surface a Blob, but in
							// Electron we stream it into a temp file first so save/finalize
							// never requires a giant renderer ArrayBuffer.
							const blobSave = await saveExportBlob(
								result.blob,
								fileName,
								smokeExportConfig.enabled ? smokeExportConfig.outputPath : null,
								sidecarForThisExport,
								smokeExportConfig.enabled ? null : exportSaveDirectory,
							);
							if (exportWasCancelled()) {
								await discardCancelledTemp(blobSave.pendingSave.tempFilePath);
								return;
							}
							saveResult = blobSave.saveResult;
							pendingOnCancel = blobSave.pendingSave;
						} else {
							saveResult = {
								success: false,
								message: t("export.noOutput", "Export produced no output"),
							};
							pendingOnCancel = { fileName };
						}

						if (saveResult.canceled) {
							if (smokeExportConfig.enabled) {
								await writeSmokeExportReport(smokeExportConfig.outputPath, {
									success: false,
									phase: "save",
									format: "mp4",
									pipelineModel: activePipelineModel,
									backendPreference,
									encodingMode,
									shadowIntensity: effectiveShadowIntensity,
									elapsedMs: smokeExportElapsedMs,
									error: "Save canceled",
									progressSamples: smokeProgressSamples,
									metrics: result.metrics,
								});
							}
							pendingExportSaveRef.current = pendingOnCancel;
							setHasPendingExportSave(true);
							setExportError(
								t(
									"export.saveCanceledPendingSave",
									"Save dialog canceled. Click Save Again to save without re-rendering.",
								),
							);
							toast.info(
								t(
									"export.saveCanceledRetry",
									"Save canceled. You can save again without re-exporting.",
								),
							);
							keepExportDialogOpen = true;
						} else if (saveResult.success && saveResult.path) {
							if (smokeExportConfig.enabled) {
								await writeSmokeExportReport(smokeExportConfig.outputPath, {
									success: true,
									phase: "saved",
									format: "mp4",
									pipelineModel: activePipelineModel,
									backendPreference,
									encodingMode,
									shadowIntensity: effectiveShadowIntensity,
									elapsedMs: smokeExportElapsedMs,
									outputPath: saveResult.path,
									progressSamples: smokeProgressSamples,
									metrics: result.metrics,
									// Exported before the fix: the preview was rebuilt after every
									// export. The end-to-end spec asserts this stays true.
									previewKept: !shouldRemountPreviewAfterExport({
										activePipelineModel: exportedPipelineModel,
										previewPipelineModel: exportPipelineModel,
									}),
								});
							}
							if (smokeExportStartedAt !== null) {
								console.log(
									`[smoke-export] Completed in ${Math.round(performance.now() - smokeExportStartedAt)}ms (${saveResult.path})`,
								);
							}
							showExportSuccessToast(saveResult.path);
							// The retry above only helps when the legacy renderer can draw.
							// When even that produced black frames the file has no picture,
							// and saying so beats a silent success message.
							if (
								typeof result.metrics?.sampledLuma === "number" &&
								result.metrics.sampledLuma <= BLACK_FRAME_LUMA_THRESHOLD
							) {
								toast.warning(
									t(
										"export.blackFramesTitle",
										"The exported video came out black",
									),
									{
										description: t(
											"export.blackFramesHint",
											"This machine could not render any frame, so the file has no picture. Try exporting again after updating your graphics driver, or from a machine with working hardware acceleration.",
										),
									},
								);
							}
							setExportedFilePath(saveResult.path);
							recordExportHistory({
								path: saveResult.path,
								name: fileName,
								format: settings.format === "gif" ? "gif" : "mp4",
							});
							// Ping the user when the app is not in front: long exports are
							// usually started and then left alone.
							if (!smokeExportConfig.enabled && !document.hasFocus()) {
								void window.electronAPI
									?.notifyExportComplete?.({
										title: t("export.completeTitle", "Export complete"),
										body: t("export.completeBody", "{{name}} is ready.", {
											name: fileName,
										}),
										filePath: saveResult.path,
									})
									.catch(() => undefined);
							}
							if (smokeExportConfig.enabled) {
								window.close();
								return;
							}
						} else {
							if (smokeExportConfig.enabled) {
								await writeSmokeExportReport(smokeExportConfig.outputPath, {
									success: false,
									phase: "save",
									format: "mp4",
									pipelineModel: activePipelineModel,
									backendPreference,
									encodingMode,
									shadowIntensity: effectiveShadowIntensity,
									elapsedMs: smokeExportElapsedMs,
									error: saveResult.message || "Failed to save video",
									progressSamples: smokeProgressSamples,
									metrics: result.metrics,
								});
							}
							setExportError(
								saveResult.message ||
									t("export.failedToSaveVideo", "Failed to save video"),
							);
							showExportErrorToast(
								saveResult.message ||
									t("export.failedToSaveVideo", "Failed to save video"),
							);
							// Keep the pending-save entry so the user can retry without
							// re-rendering. The temp file is still on disk (the main
							// process only moves/deletes it on success) and the
							// ArrayBuffer fallback still references its in-memory blob.
							if (pendingOnCancel.tempFilePath || pendingOnCancel.arrayBuffer) {
								pendingExportSaveRef.current = pendingOnCancel;
								setHasPendingExportSave(true);
								keepExportDialogOpen = true;
							}
							if (smokeExportConfig.enabled) {
								window.close();
								return;
							}
						}
					} else {
						if (smokeExportConfig.enabled) {
							await writeSmokeExportReport(smokeExportConfig.outputPath, {
								success: false,
								phase: "export",
								format: "mp4",
								pipelineModel: activePipelineModel,
								backendPreference,
								encodingMode,
								shadowIntensity: effectiveShadowIntensity,
								elapsedMs: smokeExportElapsedMs,
								error: result.error || "Export failed",
								progressSamples: smokeProgressSamples,
								metrics: result.metrics,
							});
						}
						setExportError(result.error || t("export.exportFailed", "Export failed"));
						showExportErrorToast(
							result.error || t("export.exportFailed", "Export failed"),
						);
						keepExportDialogOpen = options?.destination !== "share";
						if (smokeExportConfig.enabled) {
							window.close();
							return;
						}
					}
				}
			} catch (error) {
				if (exportWasCancelled()) return;
				console.error("Export error:", error);
				const errorMessage =
					error instanceof Error
						? error.message
						: t("export.unknownError", "Unknown error");
				if (smokeExportConfig.enabled) {
					await writeSmokeExportReport(smokeExportConfig.outputPath, {
						success: false,
						phase: "exception",
						format: settings.format,
						elapsedMs:
							smokeExportStartedAt !== null
								? Math.round(performance.now() - smokeExportStartedAt)
								: undefined,
						error: errorMessage,
					});
				}
				setExportError(errorMessage);
				showExportErrorToast(
					t("export.exportFailedWithError", "Export failed: {{error}}", {
						error: errorMessage,
					}),
				);
				keepExportDialogOpen = options?.destination !== "share";
				if (smokeExportConfig.enabled) {
					window.close();
				}
			} finally {
				// Never leave a stuck taskbar progress bar behind.
				void window.electronAPI?.setExportProgress?.(-1).catch(() => undefined);
				const wasExplicitlyCancelled =
					exportWasExplicitlyCancelled() && exportRunIdRef.current === exportRunId + 1;
				const playback = videoPlaybackRef.current;
				if (
					restoreTime !== undefined &&
					playback?.video === video &&
					(!exportWasCancelled() || wasExplicitlyCancelled)
				) {
					if (!wasPlaying || wasExplicitlyCancelled) video.currentTime = restoreTime;
					if (wasPlaying) void playback.play().catch(() => undefined);
				}
				exportRunActiveRef.current = false;
				if (!exportWasCancelled() || wasExplicitlyCancelled) {
					setIsExporting(false);
					exporterRef.current = null;
				}
				if (!exportWasCancelled()) {
					setShowExportDropdown(keepExportDialogOpen);
					// Rebuilding the preview costs a WebGL context, shader recompiles,
					// a video reload and a skeleton flash. Exporting never rebinds the
					// source, so it is only rebuilt when the export actually ran on the
					// other renderer pipeline.
					if (
						restoreTime !== undefined &&
						shouldRemountPreviewAfterExport({
							activePipelineModel: exportedPipelineModel,
							previewPipelineModel: exportPipelineModel,
						})
					) {
						remountPreview();
					} else {
						// Asserted by the end-to-end export spec: a plain export must not
						// rebuild the preview.
						console.log("[perf] export finished without rebuilding the editor preview");
					}
				}
			}
		},
		[showExportSuccessToast, t, locale],
	);

	return { handleExport, showExportSuccessToast };
}
