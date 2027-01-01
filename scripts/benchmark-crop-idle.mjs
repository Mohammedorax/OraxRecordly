// node scripts/benchmark-crop-idle.mjs [path-to-checkout]
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { buildSync } from "esbuild";
import ffmpeg from "ffmpeg-static";

const script = buildSync({
	stdin: {
		contents: `
		import { CropControl } from "./src/components/video-editor/CropControl";
		import { createRoot } from "react-dom/client";
		import { createElement } from "react";
		window.mount = video => {
			const root=createRoot(document.getElementById("app"));
			root.render(createElement(CropControl,{videoElement:video,cropRegion:{x:0,y:0,width:1,height:1}}));
			return ()=>root.unmount();
		};`,
		resolveDir: resolve(process.argv[2] ?? "."),
	},
	format: "iife",
	bundle: true,
	write: false,
	jsx: "automatic",
	define: { "process.env.NODE_ENV": '"production"' },
}).outputFiles[0].text;
const file = join(tmpdir(), `crop-${randomUUID()}.webm`);
execFileSync(ffmpeg, [
	"-loglevel",
	"error",
	"-f",
	"lavfi",
	"-i",
	"testsrc2=size=1920x1080:rate=10",
	"-t",
	"2",
	"-c:v",
	"libvpx",
	"-deadline",
	"realtime",
	"-cpu-used",
	"8",
	file,
]);
const data = readFileSync(file).toString("base64");
unlinkSync(file);
const browser = await chromium.launch({ channel: "chrome" });
try {
	const page = await browser.newPage();
	setTimeout(() => void page.close(), 60000).unref();
	await page.setContent('<div id="app"></div>');
	await page.addScriptTag({ content: script });
	console.log(
		await page.evaluate(async (data) => {
			const waitFrames = async (n) => {
				for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
			};
			// Keep both canvases on the same readback path during pixel comparisons.
			const getContext = HTMLCanvasElement.prototype.getContext;
			HTMLCanvasElement.prototype.getContext = function (type, opts) {
				return getContext.call(this, type, { ...opts, willReadFrequently: true });
			};
			const video = document.createElement("video");
			video.muted = true;
			const once = (name) =>
				new Promise((resolve) => video.addEventListener(name, resolve, { once: true }));
			let draws = 0;
			const original = CanvasRenderingContext2D.prototype.drawImage;
			CanvasRenderingContext2D.prototype.drawImage = function (...args) {
				if (this.canvas !== reference) draws++;
				return original.apply(this, args);
			};
			const reference = document.createElement("canvas");
			reference.width = 1920;
			reference.height = 1080;
			const ctx = reference.getContext("2d", { alpha: false });
			async function compare(label) {
				await waitFrames(3);
				ctx.clearRect(0, 0, 1920, 1080);
				ctx.drawImage(video, 0, 0, 1920, 1080);
				const expected = ctx.getImageData(0, 0, 1920, 1080).data;
				const actual = document
					.querySelector("#app canvas")
					.getContext("2d")
					.getImageData(0, 0, 1920, 1080).data;
				for (let i = 0; i < expected.length; i++) {
					if (expected[i] !== actual[i]) throw new Error("Frame mismatch at " + label);
				}
			}
			const unmount = window.mount(video);
			await waitFrames(5);
			const loaded = once("loadeddata");
			video.src = "data:video/webm;base64," + data;
			await loaded;
			await compare("late data");
			unmount();
			draws = 0;
			const close = window.mount(video);
			await waitFrames(30);
			const pausedDraws = draws;
			await compare("paused");
			const seek = once("seeked");
			video.currentTime = 0.3;
			await seek;
			await compare("seek");
			const beforePlay = draws;
			await video.play();
			await waitFrames(4);
			const playingDraws = draws - beforePlay;
			if (playingDraws < 1) throw new Error("No playback frames");
			video.pause();
			await compare("pause");
			video.currentTime = 1.5;
			await once("seeked");
			const end = once("ended");
			await video.play();
			await end;
			await compare("end");
			close();
			const before = draws;
			await video.play();
			await waitFrames(4);
			video.pause();
			if (draws !== before) throw new Error("Painted after unmount");
			return { pausedDraws, playingDraws, matchedFrames: 5 };
		}, data),
	);
} finally {
	await browser.close();
}
