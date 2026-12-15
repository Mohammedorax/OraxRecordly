import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Eye } from "@/components/ui/icons";
import { useScopedT } from "@/contexts/I18nContext";
import type { ClipRegion } from "../types";
import type { VideoPlaybackRef } from "../VideoPlayback";
import { findPreviewClipAtTimelineTime } from "../videoPlayback/clipPlayback";

type Props = {
	frame: RefObject<HTMLDivElement | null>;
	player: RefObject<VideoPlaybackRef | null>;
	clips: ClipRegion[];
	time: number;
	disabled: boolean;
};

/** A single, transient display-sized frame. Never seek the source or mutate
 * the scene: the editor, thumbnails and exports must always see the edits. */
export function OriginalFrameControl({ frame, player, clips, time, disabled }: Props) {
	const t = useScopedT("editor");
	const title = t("compareOriginal", "Hold to view the original frame without edits or blur");
	const canvas = useRef<HTMLCanvasElement>(null);
	const [target, setTarget] = useState<HTMLDivElement | null>(null);
	const release = () => setTarget(null);
	const show = () => {
		if (!disabled && !document.hidden && findPreviewClipAtTimelineTime(time * 1000, clips))
			setTarget(frame.current);
	};
	useLayoutEffect(() => {
		if (!target) return;
		const original = player.current?.video;
		const surface = canvas.current;
		const context = surface?.getContext("2d");
		if (
			disabled ||
			!original ||
			!surface ||
			!context ||
			!original.paused ||
			original.seeking ||
			original.readyState < 2 ||
			!original.videoWidth ||
			!original.videoHeight ||
			!surface.clientWidth ||
			!surface.clientHeight
		) {
			setTarget(null);
			return;
		}
		const density = window.devicePixelRatio || 1;
		const scale = Math.min(
			1,
			(surface.clientWidth * density) / original.videoWidth,
			(surface.clientHeight * density) / original.videoHeight,
			2048 / Math.max(original.videoWidth, original.videoHeight),
		);
		surface.width = Math.max(1, Math.round(original.videoWidth * scale));
		surface.height = Math.max(1, Math.round(original.videoHeight * scale));
		try {
			context.drawImage(original, 0, 0, surface.width, surface.height);
		} catch {
			setTarget(null);
			return;
		}
		const clear = () => setTarget(null);
		const events = ["seeking", "play", "emptied", "error"];
		for (const name of events) original.addEventListener(name, clear);
		window.addEventListener("blur", clear);
		document.addEventListener("visibilitychange", clear);
		return () => {
			surface.width = 0;
			for (const name of events) original.removeEventListener(name, clear);
			window.removeEventListener("blur", clear);
			document.removeEventListener("visibilitychange", clear);
		};
	}, [target, player, disabled]);

	return (
		<>
			<button
				type="button"
				data-compare-original
				title={title}
				aria-label={title}
				aria-pressed={Boolean(target && !disabled)}
				disabled={disabled}
				className="grid size-7 shrink-0 touch-none select-none place-items-center rounded-lg text-muted-foreground hover:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-40 aria-pressed:bg-primary/15 aria-pressed:text-primary"
				onPointerDown={(event) => {
					if (!event.isPrimary || event.button !== 0) return;
					event.preventDefault();
					event.currentTarget.setPointerCapture(event.pointerId);
					show();
				}}
				onPointerUp={release}
				onPointerCancel={release}
				onLostPointerCapture={release}
				onBlur={release}
				onKeyDown={(event) => {
					if (event.key === "Escape") return release();
					if (event.key !== " " && event.key !== "Enter") return;
					event.preventDefault();
					event.stopPropagation();
					if (!event.repeat) show();
				}}
				onKeyUp={(event) => {
					if (event.key === " " || event.key === "Enter") {
						event.preventDefault();
						event.stopPropagation();
						release();
					}
				}}
			>
				<Eye className="size-4" aria-hidden />
			</button>
			{target &&
				!disabled &&
				createPortal(
					<div className="absolute inset-0 z-50 overflow-hidden rounded-xl bg-black">
						<canvas ref={canvas} className="size-full object-contain" aria-hidden />
						<span className="absolute start-2 top-2 rounded bg-black/75 px-2 py-1 text-xs text-white">
							{t("originalFrame", "Original frame")}
						</span>
					</div>,
					target,
				)}
		</>
	);
}
