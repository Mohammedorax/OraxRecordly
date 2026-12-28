import fs from "node:fs/promises";
import path from "node:path";
import { app, ipcMain, type WebContents } from "electron";
import { PREVIEW_WINDOW_SECONDS } from "../../../src/components/video-editor/videoPlayback/proxyPlan";
import { USER_DATA_PATH } from "../../appPaths";
import { canPrepareAdaptivePreview, watchAdaptiveConversion } from "../../exportScheduling";
import { getFfmpegBinaryPath, getFfprobeBinaryPath } from "../ffmpeg/binary";
import { preparePreviewProxy } from "../ffmpeg/previewProxy";
import { resolveApprovedLocalMediaPath } from "../project/manager";
import { normalizeVideoSourcePath } from "../utils";

const filename = "preview.mp4";

async function discard(dir: string) {
	// Never recursively delete a directory or follow a replaced directory link.
	for (let attempt = 0; ; attempt++) {
		try {
			if (!(await fs.lstat(dir)).isDirectory()) return;
			await fs.rm(path.join(dir, filename), { force: true });
			await fs.rmdir(dir);
			return;
		} catch (error) {
			// Chromium may briefly hold the file open after detaching a video.
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt >= 3 || (code !== "EBUSY" && code !== "EPERM")) throw error;
			await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
		}
	}
}

async function cleanAbandonedPreviews() {
	const entries = await fs.readdir(USER_DATA_PATH, { withFileTypes: true });
	for (const entry of entries) {
		const match = /^\.preview-(\d+)-[A-Za-z0-9]{6}$/.exec(entry.name);
		if (!match || !entry.isDirectory()) continue;
		try {
			process.kill(Number(match[1]), 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") {
				await discard(path.join(USER_DATA_PATH, entry.name)).catch(() => undefined);
			}
		}
	}
}

export function registerPreviewProxyHandlers() {
	ipcMain.handle("can-prepare-adaptive-preview", () => canPrepareAdaptivePreview());
	// Adjacent windows use separate slots. Never let a renderer queue unbounded
	// transcodes or cancel another window's active playback.
	type Job = { source: string; start: number; release: () => Promise<void> };
	const slots = [new Map<WebContents, Job>(), new Map<WebContents, Job>()];
	const slot = (start: number) => slots[(start / PREVIEW_WINDOW_SECONDS) % 2];
	void cleanAbandonedPreviews().catch(() => undefined);
	app.once("before-quit", () => {
		for (const jobs of slots) for (const job of jobs.values()) void job.release();
	});
	ipcMain.handle("release-preview-proxy", async ({ sender }, source: string, start = 0) => {
		const job = slot(start)?.get(sender);
		if (job && job.source === source && job.start === start) await job.release();
	});
	ipcMain.handle(
		"create-preview-proxy",
		async (
			{ sender },
			source: string,
			startSeconds = 0,
			quality: 540 | 720 = 720,
			speculative = false,
		) => {
			const candidate = normalizeVideoSourcePath(source);
			if (!candidate || !path.isAbsolute(candidate) || /^(?:\\\\|\/\/)/.test(candidate)) {
				return { success: false, error: "unsupported" };
			}
			if (
				!Number.isSafeInteger(startSeconds) ||
				startSeconds < 0 ||
				startSeconds % PREVIEW_WINDOW_SECONDS !== 0
			)
				return { success: false, error: "unsupported" };
			const jobs = slot(startSeconds);
			const previous = jobs.get(sender)?.release();
			const controller = new AbortController();
			const ready = (async () => {
				await previous;
				if (controller.signal.aborted) return;
				const input = await resolveApprovedLocalMediaPath(candidate);
				if (!input || !/\.(mp4|mov)$/i.test(input) || /^(?:\\\\|\/\/)/.test(input)) return;
				const dir = await fs.mkdtemp(path.join(USER_DATA_PATH, `.preview-${process.pid}-`));
				return { input, dir };
			})();
			const build = (async () => {
				const job = await ready;
				if (!job || controller.signal.aborted) return;
				const output = path.join(job.dir, filename);
				const stopWatching =
					speculative === true ? watchAdaptiveConversion(controller) : undefined;
				try {
					if (controller.signal.aborted) return;
					await preparePreviewProxy(
						job.input,
						output,
						{ ffmpeg: getFfmpegBinaryPath(), ffprobe: getFfprobeBinaryPath() },
						controller,
						startSeconds,
						quality,
					);
					return output;
				} finally {
					stopWatching?.();
				}
			})();
			const release = async () => {
				if (jobs.get(sender)?.release !== release) return;
				jobs.delete(sender);
				sender.off("destroyed", release);
				sender.off("render-process-gone", release);
				sender.off("did-start-loading", release);
				controller.abort();
				await build.catch(() => undefined);
				const job = await ready.catch(() => undefined);
				if (job) await discard(job.dir).catch(() => undefined);
			};
			jobs.set(sender, { source, start: startSeconds, release });
			sender.once("destroyed", release);
			sender.once("render-process-gone", release);
			sender.once("did-start-loading", release);
			const output = await build.catch(() => undefined);
			if (!output || controller.signal.aborted) {
				await release();
				return { success: false, error: "unavailable" };
			}
			return { success: true, path: output };
		},
	);
}
