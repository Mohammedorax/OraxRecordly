import { useEffect, useRef, useState } from "react";
import { getVersionedAudioResourceUrl } from "@/components/video-editor/audio/audioResourceVersion";
import { resolveMediaResourceUrl } from "@/lib/exporter/localMediaSource";
import { getLocalMediaServerPath } from "@/lib/localMediaUrl";
import { waveformGenerator } from "../../audio/waveform/WaveformGenerator";
import { fromFileUrl } from "../../projectPersistence";
import { WAVEFORM_DEFAULT_PEAK_COUNT } from "../core/constants";
import type { AudioPeaksData } from "../core/timelineTypes";

const EMPTY_FALLBACK_RESOURCES: string[] = [];

function buildSidecarAudioCandidates(sourcePath: string): string[] {
	const normalized = sourcePath.replace(/\\/g, "/");
	const lastSlash = normalized.lastIndexOf("/");
	const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash + 1) : "";
	const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
	const dotIndex = fileName.lastIndexOf(".");
	const baseName = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;

	return [
		`${dir}${baseName}.system.wav`,
		`${dir}${baseName}.mic.wav`,
		`${dir}${baseName}.system.m4a`,
		`${dir}${baseName}.mic.m4a`,
		`${dir}${baseName}.system.webm`,
		`${dir}${baseName}.mic.webm`,
	];
}

/**
 * The file behind a preview URL. The URL carries an opaque handle rather than a
 * path, so the shared resolver is used here as everywhere else.
 */
function extractLocalPathFromMediaServerUrl(input: string): string | null {
	return getLocalMediaServerPath(input);
}

interface TimelineAudioPeaksOptions {
	/**
	 * Decoding a full media file is by far the most expensive thing the editor
	 * can do at open, so callers that only *sometimes* render the waveform pass
	 * `false` until the waveform is actually on screen. Flipping it back to
	 * `true` starts generation (and a visible `loading` flag) at that point.
	 */
	enabled?: boolean;
	enableSourceSidecarFallback?: boolean;
	fallbackResources?: string[];
	peakCount?: number;
	resourceVersion?: number;
}

export interface TimelineAudioPeaksResult {
	peaks: AudioPeaksData | null;
	loading: boolean;
}

export function useTimelineAudioPeaks(
	mediaResource: string | null | undefined,
	options: TimelineAudioPeaksOptions = {},
): TimelineAudioPeaksResult {
	const [peaks, setPeaks] = useState<AudioPeaksData | null>(null);
	const [loading, setLoading] = useState(false);
	const sourceRef = useRef(mediaResource);
	const enabled = options.enabled ?? true;
	const enableSourceSidecarFallback = options.enableSourceSidecarFallback ?? false;
	const fallbackResources = options.fallbackResources ?? EMPTY_FALLBACK_RESOURCES;
	const peakCount = options.peakCount ?? WAVEFORM_DEFAULT_PEAK_COUNT;
	const resourceVersion = options.resourceVersion ?? 0;

	useEffect(() => {
		sourceRef.current = mediaResource;
		setPeaks(null);
		// Nothing to draw yet: stay completely idle instead of fetching/decoding
		// the whole media file. The effect re-runs (and starts work) on enable.
		if (!enabled || !mediaResource) {
			setLoading(false);
			return;
		}

		setLoading(true);
		let cancelled = false;
		const controller = new AbortController();

		const run = async () => {
			const tryGenerate = async (resource: string): Promise<AudioPeaksData> => {
				const resolvedUrl = await resolveMediaResourceUrl(resource);
				const versionedUrl = getVersionedAudioResourceUrl(resolvedUrl, resourceVersion);
				return waveformGenerator.generate(
					versionedUrl,
					peakCount,
					resourceVersion,
					controller.signal,
				);
			};

			try {
				const result = await tryGenerate(mediaResource);
				if (!cancelled && sourceRef.current === mediaResource) {
					setPeaks(result);
					setLoading(false);
				}
				return;
			} catch {
				// fallthrough
			}

			if (cancelled) return;
			if (!enableSourceSidecarFallback && fallbackResources.length === 0) {
				if (!cancelled && sourceRef.current === mediaResource) {
					setLoading(false);
				}
				return;
			}

			let sourceSidecarCandidates: string[] = [];
			if (enableSourceSidecarFallback) {
				const localPathFromServer = extractLocalPathFromMediaServerUrl(mediaResource);
				const localSourcePath =
					localPathFromServer ||
					(/^file:\/\//i.test(mediaResource)
						? fromFileUrl(mediaResource)
						: mediaResource);
				if (localSourcePath) {
					sourceSidecarCandidates = buildSidecarAudioCandidates(localSourcePath);
				}
			}

			const candidates = Array.from(
				new Set([...fallbackResources, ...sourceSidecarCandidates]),
			);
			for (const candidate of candidates) {
				if (cancelled) return;
				try {
					const result = await tryGenerate(candidate);
					if (!cancelled && sourceRef.current === mediaResource) {
						setPeaks(result);
						setLoading(false);
					}
					return;
				} catch {
					// try next
				}
			}

			if (!cancelled && sourceRef.current === mediaResource) {
				setLoading(false);
			}
		};

		void run();

		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [
		enabled,
		mediaResource,
		enableSourceSidecarFallback,
		fallbackResources,
		peakCount,
		resourceVersion,
	]);

	return { peaks, loading };
}
