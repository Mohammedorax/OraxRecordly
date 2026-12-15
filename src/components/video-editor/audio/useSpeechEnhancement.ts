import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { toast } from "@/components/ui/toast";
import { useScopedT } from "@/contexts/I18nContext";
import type { AudioRegion } from "../types";

export function useSpeechEnhancement(
	selected: AudioRegion | undefined,
	regions: AudioRegion[],
	projectKey: string | null,
	setRegions: Dispatch<SetStateAction<AudioRegion[]>>,
) {
	const t = useScopedT("settings");
	const requests = useRef(new Map<string, { audioPath: string; projectKey: string | null }>());
	const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
	useLayoutEffect(() => {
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

	// Undo can free a region ID for reuse while FFmpeg is still running.
	useLayoutEffect(() => {
		for (const [id, request] of requests.current) {
			if (
				projectKey !== request.projectKey ||
				!regions.some(
					(region) => region.id === id && region.audioPath === request.audioPath,
				)
			) {
				finish(id);
			}
		}
	}, [finish, projectKey, regions]);

	const changeSpeechEnhancement = useCallback(
		async (enabled: boolean) => {
			if (!selected) return;
			const { id, audioPath, originalAudioPath } = selected;
			const token = { audioPath, projectKey };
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
				const result = await window.electronAPI.enhanceSpeechAudio(audioPath);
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
							? { ...region, audioPath: enhancedPath, originalAudioPath: audioPath }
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
		[finish, projectKey, selected, setRegions, t],
	);

	return { changeSpeechEnhancement, isEnhancing: selected ? pendingIds.has(selected.id) : false };
}
