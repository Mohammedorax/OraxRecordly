import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { GifExporter } from "./gifExporter";

vi.mock("gif.js", () => ({
	default: class extends EventEmitter {
		render() {
			this.emit("progress", 0.25);
		}
		abort() {
			this.emit("abort");
		}
	},
}));
vi.mock("./frameRenderer", () => ({
	FrameRenderer: class {
		async initialize() {}
		destroy() {}
	},
}));
vi.mock("./streamingDecoder", () => ({
	StreamingVideoDecoder: class {
		async loadMetadata() {
			return { duration: 1, width: 160, height: 90 };
		}
		getEffectiveDuration() {
			return 1;
		}
		async decodeAll() {}
		cancel() {}
		destroy() {}
	},
}));

it("settles the export when the encoder is aborted during GIF finalization", async () => {
	const exporter = new GifExporter({
		videoUrl: "recording.mp4",
		width: 160,
		height: 90,
		frameRate: 15,
		loop: true,
		sizePreset: "medium",
		wallpaper: "#000000",
		zoomRegions: [],
		showShadow: false,
		shadowIntensity: 0,
		backgroundBlur: 0,
		cropRegion: { x: 0, y: 0, width: 1, height: 1 },
		onProgress: (progress) => {
			if (progress.renderProgress === 25) exporter.cancel();
		},
	});

	await expect(exporter.export()).resolves.toEqual({ success: false, error: "Export cancelled" });
});
