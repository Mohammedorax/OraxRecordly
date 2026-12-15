import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, expect, test } from "@playwright/test";
import {
	ensureSampleVideo,
	pickFreePort,
	probeMedia,
	repoRoot,
	resolveElectronBinary,
	verifyPlayback,
	videoPackets,
	waitForCdpEndpoint,
} from "./helpers";

// Use only synthetic canvas frames and an isolated profile. No permission
// prompts or real screen/microphone content are needed for this test.
test("browser capture survives a process exit and honors discard", async () => {
	const root = await fs.realpath(
		await fs.mkdtemp(path.join(os.tmpdir(), "recordly-capture-test-")),
	);
	const recordings = path.join(root, "recordings");
	const cache = path.join(recordings, "Cache");
	const profile = path.join(root, "userdata");
	await fs.mkdir(recordings);
	await fs.mkdir(profile);
	const input = await ensureSampleVideo(root);
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	async function run(action: "record" | "restart") {
		const port = await pickFreePort();
		const child = spawn(resolveElectronBinary(), [repoRoot], {
			cwd: repoRoot,
			env: {
				...env,
				ELECTRON_CDP_PORT: String(port),
				RECORDLY_DEV_OPEN_RECORDING_INPUT: input,
				RECORDLY_TEST_RECORDINGS_DIR: recordings,
				RECORDLY_USER_DATA_DIR: profile,
			},
			stdio: "ignore",
			windowsHide: true,
		});
		let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
		try {
			await waitForCdpEndpoint(port, 60000);
			browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
			const context = browser.contexts()[0];
			// Startup may briefly expose another window before the editor is ready.
			const editor = () => context.pages().find((p) => p.url().includes("windowType=editor"));
			await expect.poll(() => Boolean(editor()), { timeout: 60000 }).toBe(true);
			const page = editor()!;
			await page.waitForSelector("video", { timeout: 60000 });
			if (action === "restart") {
				await expect
					.poll(async () => (await fs.readdir(cache)).includes("recording-12346.webm"), {
						timeout: 30000,
					})
					.toBe(true);
				return;
			}
			await expect.poll(async () => (await fs.readdir(profile)).length).toBeGreaterThan(0);
			const result = await page.evaluate(async () => {
				const api = (
					window as unknown as {
						electronAPI: {
							openBrowserCapture: (name: string) => Promise<string>;
							appendBrowserCapture: (
								id: string,
								data: ArrayBuffer,
							) => Promise<boolean>;
							closeBrowserCapture: (
								id: string,
								discard: boolean,
							) => Promise<{ path?: string }>;
						};
					}
				).electronAPI;
				const canvas = document.createElement("canvas");
				canvas.width = 320;
				canvas.height = 180;
				const ctx = canvas.getContext("2d")!;
				// Request a frame after each draw instead of racing a separate capture timer.
				const stream = canvas.captureStream(0);
				const video = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
				// Exercise the audio decoder too, without opening a physical input.
				const audio = new AudioContext();
				const sink = audio.createMediaStreamDestination();
				const silence = audio.createConstantSource();
				silence.offset.value = 0;
				silence.connect(sink);
				silence.start();
				await audio.resume();
				stream.addTrack(sink.stream.getAudioTracks()[0]);
				const rec = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8,opus" });
				const parts: Blob[] = [];
				rec.ondataavailable = (e) => {
					if (e.data.size) parts.push(e.data);
				};
				const stopped = new Promise<void>((resolve) => {
					rec.onstop = () => resolve();
				});
				rec.start(200);
				for (let i = 0; i < 30; i++) {
					ctx.fillStyle = `hsl(${i * 12} 85% 50%)`;
					ctx.fillRect(0, 0, 320, 180);
					ctx.fillStyle = "white";
					ctx.fillRect(i * 9, 30, 35, 70);
					video.requestFrame();
					await new Promise((resolve) => setTimeout(resolve, 70));
				}
				rec.stop();
				await stopped;
				stream.getTracks().forEach((track) => track.stop());
				await audio.close();
				async function upload(index: number) {
					const id = await api.openBrowserCapture("recording-" + index + ".webm");
					// A crash does not deliver the last MediaRecorder data event.
					for (const blob of index === 12346 ? parts.slice(0, -1) : parts)
						await api.appendBrowserCapture(id, await blob.arrayBuffer());
					return id;
				}
				await api.closeBrowserCapture(await upload(12344), true);
				const saved = await api.closeBrowserCapture(await upload(12345), false);
				await upload(12346);
				const raw = async (chunks: Blob[]) =>
					Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
				return {
					path: saved.path,
					chunks: parts.length,
					full: await raw(parts),
					interrupted: await raw(parts.slice(0, -1)),
				};
			});
			await fs.writeFile(path.join(root, "12345.webm"), Buffer.from(result.full));
			await fs.writeFile(path.join(root, "12346.webm"), Buffer.from(result.interrupted));
			expect(result.chunks).toBeGreaterThan(1);
			expect(result.path).toBe(path.join(cache, "recording-12345.webm"));
			expect((await fs.readdir(cache)).filter((f) => f.endsWith(".part"))).toHaveLength(1);
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			}
			await browser?.close().catch(() => undefined);
		}
	}
	try {
		await run("record");
		await run("restart");
		for (const index of [12345, 12346]) {
			const file = path.join(cache, "recording-" + index + ".webm");
			expect(Number((await probeMedia(file)).format.duration)).toBeGreaterThan(1);
			// Audio can outlast a busy canvas. Compare every compressed video packet
			// to the exact input, then seek to the last real frame, not the audio tail.
			const inputPackets = await videoPackets(path.join(root, index + ".webm"));
			const outputPackets = await videoPackets(file);
			expect(inputPackets.length).toBeGreaterThan(1);
			expect(outputPackets.map((p) => p.data_hash)).toEqual(
				inputPackets.map((p) => p.data_hash),
			);
			const last = Number(outputPackets[outputPackets.length - 1].pts_time);
			expect(last).toBeGreaterThan(1);
			await verifyPlayback(file, last);
		}
		expect(
			(await fs.readdir(cache)).filter((f) => f.includes("12344") || f.endsWith(".part")),
		).toEqual([]);
	} finally {
		await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
	}
});
