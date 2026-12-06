import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { toast } from "@/components/ui/toast";
import { useScopedT } from "@/contexts/I18nContext";
import type { SpeechEnhancementOptions } from "@/lib/audioEnhancement";
import { probeAudioDurationMs } from "../timeline/hooks/actions/useTimelineAudioActions";
import type { AudioRegion } from "../types";

export function useSpeechEnhancement(
	selected: AudioRegion | undefined,
	setRegions: Dispatch<SetStateAction<AudioRegion[]>>,
) {
	const t = useScopedT("settings");
	const requests = useRef(new Map<string, symbol>());
	const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
	useEffect(() => {
		const active = requests.current;
		return () => active.clear();
	}, []);

	const finish = useCallback((id: string) => {
		requests.current.delete(id);
		setPendingIds((old) => {
			if (!old.has(id)) return old;
			const next = new Set(old);
			next.delete(id);
			return next;
		});
	}, []);

	const changeSpeechEnhancement = useCallback(
		async (enabled: boolean) => {
			if (!selected) return;
			const { id, audioPath, originalAudioPath } = selected;
			const token = Symbol();
			if (!enabled) {
				finish(id);
				if (originalAudioPath) {
					setRegions((regions) =>
						regions.map((region) =>
							region.id === id && region.audioPath === audioPath
								? {
										...region,
										audioPath: originalAudioPath,
										originalAudioPath: undefined,
									}
								: region,
						),
					);
				}
				return;
			}

			requests.current.set(id, token);
			setPendingIds((old) => new Set(old).add(id));
			try {
				const result = await window.electronAPI.enhanceSpeechAudio(
					originalAudioPath ?? audioPath,
					selected.enhancementOptions,
				);
				if (requests.current.get(id) !== token) return;
				if (result.storageFull) {
					toast.error(
						t(
							"audio.enhancementStorageFull",
							"The recordings drive is full. Free space or choose another recordings folder, then try again.",
						),
					);
					return;
				}
				const enhancedPath = result.path;
				if (!result.success || !enhancedPath) throw new Error("No enhanced audio");
				setRegions((regions) =>
					regions.map((region) =>
						region.id === id && region.audioPath === audioPath
							? {
									...region,
									audioPath: enhancedPath,
									originalAudioPath: originalAudioPath ?? audioPath,
								}
							: region,
					),
				);
			} catch {
				if (requests.current.get(id) === token) {
					toast.error(
						t(
							"audio.enhancementFailed",
							"Could not enhance the audio. Check the source file and available disk space.",
						),
					);
				}
			} finally {
				if (requests.current.get(id) === token) finish(id);
			}
		},
		[finish, selected, setRegions, t],
	);

	const relinkAudio = useCallback(async () => {
		if (!selected || requests.current.has(selected.id)) return;
		const { id, audioPath } = selected;
		const token = Symbol();
		requests.current.set(id, token);
		setPendingIds((old) => new Set(old).add(id));
		try {
			const result = await window.electronAPI.openAudioFilePicker();
			if (!result.success || !result.path) return;
			const replacement = result.path;
			const duration = await probeAudioDurationMs(replacement);
			if (requests.current.get(id) !== token) return;
			const requiredDuration =
				(selected.sourceStartMs ?? 0) + selected.endMs - selected.startMs;
			if (!Number.isFinite(duration) || duration < requiredDuration) {
				toast.error(
					t(
						"audio.invalidReplacement",
						"Choose a readable audio file long enough to cover this edit.",
					),
				);
				return;
			}
			setRegions((regions) =>
				regions.map((region) => {
					const required = (region.sourceStartMs ?? 0) + region.endMs - region.startMs;
					return region.id === id &&
						region.audioPath === audioPath &&
						required <= duration
						? {
								...region,
								audioPath: replacement,
								originalAudioPath: undefined,
								sourceDurationMs: duration,
							}
						: region;
				}),
			);
		} catch {
			if (requests.current.get(id) === token) {
				toast.error(
					t(
						"audio.invalidReplacement",
						"Choose a readable audio file long enough to cover this edit.",
					),
				);
			}
		} finally {
			if (requests.current.get(id) === token) finish(id);
		}
	}, [selected, finish, setRegions, t]);

	const changeEnhancementOptions = useCallback(
		(options: SpeechEnhancementOptions) => {
			if (!selected) return;
			setRegions((regions) =>
				regions.map((region) =>
					region.id === selected.id ? { ...region, enhancementOptions: options } : region,
				),
			);
		},
		[selected, setRegions],
	);

	return {
		changeEnhancementOptions,
		changeSpeechEnhancement,
		relinkAudio,
		isEnhancing: selected ? pendingIds.has(selected.id) : false,
	};
}
