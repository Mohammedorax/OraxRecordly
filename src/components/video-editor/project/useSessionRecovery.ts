import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "@/components/ui/toast";
import { useScopedT } from "@/contexts/I18nContext";
import { loadAppSetting, saveAppSetting } from "@/lib/appSettings";
import type { TimelineEditorHandle } from "../timeline/TimelineEditor";
import type { VideoPlaybackRef } from "../VideoPlayback";

type Position = {
	id: string;
	time: number;
	clip: string | null;
	range?: { start: number; end: number };
	updated: number;
};
type SessionInput = {
	id: string | null;
	time: number;
	duration: number;
	clip: string | null;
	clips: readonly { id: string }[];
	select: (clip: string | null) => void;
	player: RefObject<VideoPlaybackRef | null>;
	timeline: RefObject<TimelineEditorHandle | null>;
};

const key = "editor.interruptedPosition.v1";
// Keep only view state. Media and project data always go through the project loader.
export function useSessionRecovery(input: SessionInput) {
	const latest = useRef(input);
	useLayoutEffect(() => {
		latest.current = input;
	});
	const t = useScopedT("settings");
	const labels = useRef(t);
	labels.current = t;
	const id = input.id;
	useEffect(() => {
		if (!id) return;
		let previous = "";
		let active = true;
		const saved = loadAppSetting<Position>(key);
		const toastId = "restore-editor-position";
		const offer = window.setTimeout(() => {
			if (
				saved?.id !== id ||
				!Number.isFinite(saved.time) ||
				saved.time < 0 ||
				!Number.isFinite(saved.updated) ||
				Date.now() - saved.updated > 7 * 86400000
			)
				return;
			toast(
				labels.current("performance.resume", "An earlier editing session was interrupted."),
				{
					id: toastId,
					duration: 12000,
					action: {
						label: labels.current("performance.restore", "Restore position"),
						onClick: () => {
							const state = latest.current;
							if (!active || state.id !== id || !state.player.current) return;
							state.player.current.pause();
							state.player.current.seekTimeline(Math.min(saved.time, state.duration));
							if (saved.clip && state.clips.some((c) => c.id === saved.clip))
								state.select(saved.clip);
							if (
								saved.range &&
								Number.isFinite(saved.range.start) &&
								Number.isFinite(saved.range.end)
							)
								state.timeline.current?.restoreViewRange(saved.range);
						},
					},
				},
			);
		}, 0);
		function checkpoint() {
			const state = latest.current;
			if (state.id !== id || !Number.isFinite(state.time)) return;
			const data = {
				id,
				time: state.time,
				clip: state.clip,
				range: state.timeline.current?.getViewRange(),
			};
			const signature = JSON.stringify(data);
			if (previous !== signature && saveAppSetting(key, { ...data, updated: Date.now() }))
				previous = signature;
		}
		const timer = window.setInterval(checkpoint, 10000);
		function clear() {
			if (previous && loadAppSetting<Position>(key)?.id === id) saveAppSetting(key, null);
		}
		window.addEventListener("pagehide", clear);
		return () => {
			active = false;
			window.clearTimeout(offer);
			window.clearInterval(timer);
			window.removeEventListener("pagehide", clear);
			toast.dismiss(toastId);
			clear();
		};
	}, [id]);
}
