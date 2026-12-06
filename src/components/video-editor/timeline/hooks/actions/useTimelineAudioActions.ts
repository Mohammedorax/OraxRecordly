import { useCallback, useMemo } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { resolveMediaElementSource } from "@/lib/exporter/localMediaSource";
import type { TimelineAudioRegion } from "../../core/timelineTypes";
import { resolveAudioPlacement } from "../utils/timelineAudioPlacement";
import { timelineNotifications } from "../utils/timelineNotifications";

interface AudioFilePickerResult {
	success: boolean;
	path?: string;
}

interface TimelineAudioActionsDeps {
	openFilePicker: () => Promise<AudioFilePickerResult | null | undefined>;
	probeAudioDurationMs: (audioPath: string) => Promise<number>;
	reportError: (title: string, description: string) => void;
}

interface UseTimelineAudioActionsParams {
	timeline: {
		videoDuration: number;
		totalMs: number;
		currentTimeMs: number;
	};
	regions: {
		audio: TimelineAudioRegion[];
	};
	onAudioAdded?: (
		span: { start: number; end: number },
		audioPath: string,
		trackIndex?: number,
		sourceDurationMs?: number,
	) => void;
	deps?: Partial<TimelineAudioActionsDeps>;
}

async function defaultOpenFilePicker(): Promise<AudioFilePickerResult | null | undefined> {
	return window.electronAPI.openAudioFilePicker();
}

export async function probeAudioDurationMs(audioPath: string): Promise<number> {
	const resolved = await resolveMediaElementSource(audioPath);
	return new Promise<number>((resolve) => {
		const audio = new Audio();
		audio.preload = "metadata";
		const finish = (duration: number) => {
			clearTimeout(timeout);
			audio.removeEventListener("loadedmetadata", handleMetadata);
			audio.removeEventListener("error", handleError);
			audio.removeAttribute("src");
			audio.load();
			resolved.revoke();
			resolve(duration);
		};
		const handleMetadata = () => finish(Math.round(audio.duration * 1000));
		const handleError = () => finish(0);
		const timeout = setTimeout(handleError, 15000);
		audio.addEventListener("loadedmetadata", handleMetadata);
		audio.addEventListener("error", handleError);
		audio.src = resolved.src;
	});
}

function buildTimelineAudioActionsDeps(
	overrides?: Partial<TimelineAudioActionsDeps>,
): TimelineAudioActionsDeps {
	return {
		openFilePicker: overrides?.openFilePicker ?? defaultOpenFilePicker,
		probeAudioDurationMs: overrides?.probeAudioDurationMs ?? probeAudioDurationMs,
		reportError: overrides?.reportError ?? timelineNotifications.error,
	};
}

export function useTimelineAudioActions({
	timeline,
	regions,
	onAudioAdded,
	deps: depsOverrides,
}: UseTimelineAudioActionsParams) {
	const { videoDuration, totalMs, currentTimeMs } = timeline;
	const { audio: audioRegions } = regions;
	const t = useScopedT("editor");
	const deps = useMemo(() => buildTimelineAudioActionsDeps(depsOverrides), [depsOverrides]);

	const handleAddAudio = useCallback(
		async (preferredTrackIndex?: number) => {
			if (!videoDuration || videoDuration === 0 || totalMs === 0 || !onAudioAdded) {
				return;
			}

			const result = await deps.openFilePicker();
			if (!result?.success || !result.path) {
				return;
			}

			const audioPath = result.path;
			const audioDurationMs = await deps.probeAudioDurationMs(audioPath).catch(() => 0);
			if (!Number.isFinite(audioDurationMs) || audioDurationMs <= 0) {
				deps.reportError(
					t("audio.readFailed", "Could not read audio file"),
					t(
						"audio.readFailedDescription",
						"The selected file may be corrupted or in an unsupported format.",
					),
				);
				return;
			}

			const startPos = Math.max(0, Math.min(currentTimeMs, totalMs));
			if (totalMs - startPos <= 0) {
				deps.reportError(
					t("audio.cannotPlace", "Cannot place audio here"),
					t(
						"audio.noRemainingSpace",
						"There is no remaining space at the current playhead position.",
					),
				);
				return;
			}

			const placement = resolveAudioPlacement({
				audioRegions,
				startPos,
				totalMs,
				audioDurationMs,
				preferredTrackIndex,
			});
			if (!placement) {
				deps.reportError(
					t("audio.cannotPlace", "Cannot place audio here"),
					t(
						"audio.alreadyExists",
						"Audio region already exists at this location or not enough space available.",
					),
				);
				return;
			}

			onAudioAdded(
				{ start: startPos, end: startPos + placement.durationMs },
				audioPath,
				placement.trackIndex,
				audioDurationMs,
			);
		},
		[videoDuration, totalMs, onAudioAdded, deps, currentTimeMs, audioRegions, t],
	);

	return { handleAddAudio };
}
