import { Card, Description, Label, Tag, TagGroup } from "@heroui/react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DownloadSimple as Download, FilmSlate as Film, Image } from "@/components/ui/icons";
import { Switch } from "@/components/ui/switch";
import { useScopedT } from "@/contexts/I18nContext";
import type {
	ExportEncodingMode,
	ExportFormat,
	ExportMp4FrameRate,
	ExportPipelineModel,
	ExportQuality,
	GifFrameRate,
	GifSizePreset,
} from "@/lib/exporter/types";
import { GIF_FRAME_RATES, GIF_SIZE_PRESETS, MP4_FRAME_RATES } from "@/lib/exporter/types";
import {
	type ExportHistoryEntry,
	readExportHistory,
	removeExportHistoryEntries,
} from "./export/exportHistory";

interface ExportSettingsMenuProps {
	exportFormat: ExportFormat;
	onExportFormatChange?: (format: ExportFormat) => void;
	exportQuality: ExportQuality;
	onExportQualityChange?: (quality: ExportQuality) => void;
	exportEncodingMode: ExportEncodingMode;
	onExportEncodingModeChange?: (encodingMode: ExportEncodingMode) => void;
	mp4FrameRate: ExportMp4FrameRate;
	onMp4FrameRateChange?: (frameRate: ExportMp4FrameRate) => void;
	exportPipelineModel?: ExportPipelineModel;
	experimentalNvidiaCudaExport?: boolean;
	onExperimentalNvidiaCudaExportChange?: (enabled: boolean) => void;
	nvidiaCudaExportAvailable?: boolean;
	showCaptionSidecarOption?: boolean;
	includeCaptionSidecar?: boolean;
	onIncludeCaptionSidecarChange?: (enabled: boolean) => void;
	showRecordingLabel?: boolean;
	onShowRecordingLabelChange?: (enabled: boolean) => void;
	alwaysAskExportLocation?: boolean;
	onAlwaysAskExportLocationChange?: (enabled: boolean) => void;
	/** Destination shown next to the "ask where to save" switch. */
	exportDirectoryPath?: string | null;
	/** Pre-export size hint, already formatted (e.g. "24.3 MB"). */
	estimatedSizeLabel?: string | null;
	mp4OutputDimensions?: Record<ExportQuality, { width: number; height: number }>;
	gifFrameRate: GifFrameRate;
	onGifFrameRateChange?: (rate: GifFrameRate) => void;
	gifLoop: boolean;
	onGifLoopChange?: (loop: boolean) => void;
	gifSizePreset: GifSizePreset;
	onGifSizePresetChange?: (preset: GifSizePreset) => void;
	gifOutputDimensions: { width: number; height: number };
	onExport?: () => void;
	queueControls?: ReactNode;
	className?: string;
}

function Choices<T extends string | number>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: { value: T; label: ReactNode; textValue?: string; description?: string }[];
	onChange?: (value: T) => void;
}) {
	return (
		<div className="flex flex-col gap-2">
			<Label>{label}</Label>
			<TagGroup
				aria-label={label}
				selectionMode="single"
				disallowEmptySelection
				selectedKeys={[String(value)]}
				onSelectionChange={(keys) => {
					if (keys === "all") return;
					const selected = options.find((option) => keys.has(String(option.value)));
					if (selected) onChange?.(selected.value);
				}}
				size="lg"
			>
				<TagGroup.List className="flex gap-2">
					{options.map((option) => (
						<Tag
							key={option.value}
							id={String(option.value)}
							textValue={
								option.textValue ??
								(typeof option.label === "string"
									? option.label
									: String(option.value))
							}
							className="h-auto min-h-10 flex-1 justify-center flex-col gap-0.5 py-2"
						>
							{option.label}
							{option.description && (
								<bdi dir="ltr" className="text-[10px] opacity-70">
									{option.description}
								</bdi>
							)}
						</Tag>
					))}
				</TagGroup.List>
			</TagGroup>
		</div>
	);
}
export function ExportSettingsMenu({
	exportFormat,
	onExportFormatChange,
	exportQuality,
	onExportQualityChange,
	exportEncodingMode,
	onExportEncodingModeChange,
	mp4FrameRate,
	onMp4FrameRateChange,
	exportPipelineModel = "modern",
	experimentalNvidiaCudaExport = false,
	onExperimentalNvidiaCudaExportChange,
	nvidiaCudaExportAvailable = false,
	showCaptionSidecarOption = false,
	includeCaptionSidecar = false,
	onIncludeCaptionSidecarChange,
	showRecordingLabel = false,
	onShowRecordingLabelChange,
	alwaysAskExportLocation = false,
	onAlwaysAskExportLocationChange,
	exportDirectoryPath = null,
	estimatedSizeLabel = null,
	mp4OutputDimensions,
	gifFrameRate,
	onGifFrameRateChange,
	gifLoop,
	onGifLoopChange,
	gifSizePreset,
	onGifSizePresetChange,
	gifOutputDimensions,
	onExport,
	queueControls,
	className,
}: ExportSettingsMenuProps) {
	const tSettings = useScopedT("settings");
	// The menu mounts when the export popover opens, so this reflects the latest
	// finished exports without any cross-component subscription.
	const [exportHistory, setExportHistory] = useState<ExportHistoryEntry[]>([]);
	useEffect(() => {
		const entries = readExportHistory();
		setExportHistory(entries);
		// Drop entries whose file is gone: offering "show in folder" for a deleted
		// export is worse than not listing it, and this also clears stale history.
		void (async () => {
			const missing: string[] = [];
			for (const entry of entries) {
				const result = await window.electronAPI?.pathExists?.(entry.path).catch(() => null);
				if (result && !result.exists) {
					missing.push(entry.path);
				}
			}
			if (missing.length > 0) {
				setExportHistory(removeExportHistoryEntries(missing));
			}
		})();
	}, []);
	const isLegacyModel = exportPipelineModel === "legacy";

	return (
		<Card className={className}>
			<Card.Header className="shrink-0">
				<Card.Title>{tSettings("export.title", "Export")}</Card.Title>
			</Card.Header>
			{/* Scroll settings independently so the action stays reachable on short displays. */}
			<Card.Content className="-mx-2 min-h-0 flex-auto gap-4 overflow-y-auto overscroll-contain px-2 py-1 [&>*]:shrink-0">
				<Choices
					label={tSettings("export.format", "Format")}
					value={exportFormat}
					onChange={onExportFormatChange}
					options={[
						{
							value: "mp4",
							textValue: tSettings("export.mp4"),
							label: (
								<span className="flex items-center gap-2">
									<Film />
									{tSettings("export.mp4")}
								</span>
							),
						},
						{
							value: "gif",
							textValue: tSettings("export.gif"),
							label: (
								<span className="flex items-center gap-2">
									<Image />
									{tSettings("export.gif")}
								</span>
							),
						},
					]}
				/>
				{exportFormat === "mp4" ? (
					<>
						<Choices
							label={tSettings("export.qualityTitle", "Quality")}
							value={exportQuality}
							onChange={onExportQualityChange}
							options={(["medium", "good", "high", "source"] as const).map(
								(value, index) => ({
									value,
									label: tSettings(
										`export.quality.${["low", "medium", "high", "original"][index]}`,
									),
									description: mp4OutputDimensions
										? `${mp4OutputDimensions[value].width} × ${mp4OutputDimensions[value].height}`
										: undefined,
								}),
							)}
						/>
						<Choices
							label={tSettings("export.encodingTitle", "Encoding")}
							value={exportEncodingMode}
							onChange={onExportEncodingModeChange}
							options={(["fast", "balanced", "quality"] as const).map((value) => ({
								value,
								label: tSettings(
									`export.encoding.${value}`,
									{ fast: "Fast", balanced: "Balanced", quality: "Quality" }[
										value
									],
								),
							}))}
						/>
						{estimatedSizeLabel ? (
							<p className="text-muted-foreground text-xs">
								{tSettings(
									"export.estimatedSize",
									"Estimated size: about {{size}}",
									{
										size: estimatedSizeLabel,
									},
								)}
							</p>
						) : null}
						<Choices
							label={tSettings("export.fpsTitle", "FPS")}
							value={mp4FrameRate}
							onChange={onMp4FrameRateChange}
							options={MP4_FRAME_RATES.map((value) => ({
								value,
								label: String(value),
							}))}
						/>
						{!isLegacyModel && nvidiaCudaExportAvailable && (
							<Switch
								checked={experimentalNvidiaCudaExport}
								onCheckedChange={onExperimentalNvidiaCudaExportChange}
							>
								<Label>{tSettings("export.nvidiaCuda.title", "NVIDIA CUDA")}</Label>
							</Switch>
						)}
						{showCaptionSidecarOption && (
							<div>
								<Switch
									checked={includeCaptionSidecar}
									onCheckedChange={onIncludeCaptionSidecarChange}
								>
									<Label>
										{tSettings(
											"export.captionSidecar.title",
											"Export captions file",
										)}
									</Label>
								</Switch>
								<Description>
									{tSettings(
										"export.captionSidecar.hint",
										"Save .srt and .vtt files next to your exported video.",
									)}
								</Description>
							</div>
						)}
						<div>
							<Switch
								checked={showRecordingLabel}
								onCheckedChange={onShowRecordingLabelChange}
							>
								<Label>
									{tSettings(
										"export.recordingLabel.title",
										"Show clip name and date",
									)}
								</Label>
							</Switch>
							<Description>
								{tSettings(
									"export.recordingLabel.hint",
									"Burn the clip name with the recording date and time into the video.",
								)}
							</Description>
						</div>
					</>
				) : (
					<>
						<Choices
							label={tSettings("export.fpsTitle", "FPS")}
							value={gifFrameRate}
							onChange={onGifFrameRateChange}
							options={GIF_FRAME_RATES.map((rate) => ({
								value: rate.value,
								// The menu shows the bare rate; the descriptive label is
								// used in the GIF options panel instead.
								label: String(rate.value),
							}))}
						/>
						<Choices
							label={tSettings("export.size", "Size")}
							value={gifSizePreset}
							onChange={onGifSizePresetChange}
							options={Object.entries(GIF_SIZE_PRESETS).map(([key, preset]) => ({
								value: key as GifSizePreset,
								label: tSettings(`export.gifSizePresets.${key}`, preset.label),
							}))}
						/>
						<Description>
							<bdi dir="ltr">
								{gifOutputDimensions.width} × {gifOutputDimensions.height}px
							</bdi>
						</Description>
						<Switch checked={gifLoop} onCheckedChange={onGifLoopChange}>
							<Label>{tSettings("export.loop")}</Label>
						</Switch>
					</>
				)}
				<div>
					<Switch
						checked={alwaysAskExportLocation}
						onCheckedChange={onAlwaysAskExportLocationChange}
					>
						<Label>
							{tSettings("export.exportLocation.title", "Ask where to save")}
						</Label>
					</Switch>
					{!alwaysAskExportLocation && (
						<Description className="[overflow-wrap:anywhere]">
							{exportDirectoryPath
								? tSettings(
										"export.exportLocation.hint",
										"Exports are saved to {{path}}",
										{ path: `\u2066${exportDirectoryPath}\u2069` },
									)
								: tSettings(
										"export.exportLocation.hintFallback",
										"Exports are saved to your OraxRecordly folder.",
									)}
						</Description>
					)}
				</div>
				{exportHistory.length > 0 ? (
					<div className="flex flex-col gap-1">
						<Label>{tSettings("export.history.title", "Recent exports")}</Label>
						{exportHistory.slice(0, 3).map((entry) => (
							<div
								key={entry.path}
								className="flex items-center justify-between gap-2"
							>
								<bdi
									className="truncate text-muted-foreground text-xs"
									title={entry.path}
								>
									{entry.name}
								</bdi>
								<Button
									variant="ghost"
									size="sm"
									className="h-6 shrink-0 px-2 text-xs"
									onClick={() =>
										void window.electronAPI
											?.revealInFolder?.(entry.path)
											.catch(() => undefined)
									}
								>
									{tSettings("export.history.reveal", "Show in folder")}
								</Button>
							</div>
						))}
					</div>
				) : null}
				{queueControls}
			</Card.Content>
			<Card.Footer className="shrink-0">
				<Button size="lg" onClick={onExport} className="w-full">
					<Download />
					{tSettings("export.exportVideo", undefined, {
						format: exportFormat === "gif" ? "GIF" : "MP4",
					})}
				</Button>
			</Card.Footer>
		</Card>
	);
}
