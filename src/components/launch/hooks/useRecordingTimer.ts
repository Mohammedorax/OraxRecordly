import { useEffect, useMemo, useRef, useState } from "react";

export function useRecordingTimer(recording: boolean, paused: boolean) {
	const [elapsed, setElapsed] = useState(0);
	const accumulated = useRef(0);
	useEffect(() => {
		if (!recording) {
			accumulated.current = 0;
			setElapsed(0);
			return;
		}
		if (paused) return;
		// Wall-clock adjustments should never trigger an early automatic stop.
		const start = performance.now();
		const tick = () =>
			setElapsed(Math.floor((accumulated.current + performance.now() - start) / 1000));
		tick();
		const timer = window.setInterval(tick, 1000);
		return () => {
			window.clearInterval(timer);
			accumulated.current += performance.now() - start;
		};
	}, [recording, paused]);

	const formatTime = useMemo(
		() => (seconds: number) => {
			const m = Math.floor(seconds / 60)
				.toString()
				.padStart(2, "0");
			const s = (seconds % 60).toString().padStart(2, "0");
			return `${m}:${s}`;
		},
		[],
	);

	return { elapsed, formatTime };
}
