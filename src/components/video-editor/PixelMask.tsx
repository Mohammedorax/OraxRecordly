import type { Application } from "pixi.js";
import { useLayoutEffect, useRef } from "react";
import { samplePixelGrid } from "./pixelate";

type Props = {
	app: Application | null;
	x: number;
	y: number;
	width: number;
	height: number;
	strength: number;
};
export function PixelMask({ app, x, y, width, height, strength }: Props) {
	const ref = useRef<HTMLCanvasElement>(null);
	useLayoutEffect(() => {
		const buffer = ref.current;
		if (!app?.renderer || !buffer) return;
		const runner = app.renderer.runners.postrender;
		const listener = {
			postrender() {
				if (!app.renderer || !app.screen.width || !app.screen.height) return;
				const ratio = app.canvas.width / app.screen.width;
				const vertical = app.canvas.height / app.screen.height;
				try {
					samplePixelGrid(
						buffer,
						app.canvas,
						x * ratio,
						y * vertical,
						width * ratio,
						height * vertical,
						strength * ratio,
					);
				} catch {
					// Keep the opaque backing if a renderer is lost.
					buffer.width = 1;
				}
			},
		};
		runner.add(listener);
		// Paused editors have no running ticker. Draw once so the mask is immediately visible.
		if (!app.ticker.started) app.render();
		return () => {
			if (app.renderer) runner.remove(listener);
		};
	}, [app, x, y, width, height, strength]);
	return (
		<canvas
			aria-hidden="true"
			ref={ref}
			className="absolute inset-0 h-full w-full"
			style={{ imageRendering: "pixelated", backgroundColor: "#171717" }}
		/>
	);
}
