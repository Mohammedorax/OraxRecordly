// Run after build:app on a desktop with a notification area.
// --recording-state also starts cursor/interaction tracking. Use only on
// an isolated machine with no other user activity. No media is requested.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron as electron } from "playwright";

const recording = process.argv.includes("--recording-state");
const executablePath = createRequire(import.meta.url)("electron");
const hudUrl = "windowType=hud-overlay";
const editorUrl = "windowType=editor";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-tray-"));

async function run(fallback) {
	const profile = path.join(root, fallback ? "fallback" : "normal");
	const recordings = path.join(profile, "recordings");
	await fs.mkdir(recordings, { recursive: true });
	const env = {
		...process.env,
		RECORDLY_USER_DATA_DIR: profile,
		RECORDLY_TEST_RECORDINGS_DIR: recordings,
	};
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.RECORDLY_DEV_OPEN_RECORDING_INPUT;
	const app = await electron.launch({
		executablePath,
		args: [process.cwd()],
		env,
		timeout: 60000,
	});
	const child = app.process();
	// Playwright's attached main-process debugger can delay OS process exit.
	// Verify Electron's final quit event, then detach the test process.
	const marker = path.join(profile, "quit.json");
	const pid = await app.evaluate(({ app }, file) => {
		const fs = process.getBuiltinModule("node:fs");
		app.once("quit", (_, code) => fs.writeFileSync(file, JSON.stringify({ code })));
		return process.pid;
	}, marker);
	const didQuit = async () =>
		fs.readFile(marker, "utf8").then(
			(raw) => JSON.parse(raw).code === 0,
			() => false,
		);
	const when = async (label, predicate) => {
		const deadline = Date.now() + 30000;
		do {
			const result = await predicate();
			if (result) return result;
			await delay(150);
		} while (Date.now() < deadline);
		throw new Error(label);
	};
	const find = async (query) => {
		const page = await when(query, () => app.windows().find((p) => p.url().includes(query)));
		await page.waitForFunction(() => Boolean(window.electronAPI));
		return page;
	};
	const visible = (query) =>
		app.evaluate(
			({ BrowserWindow }, text) =>
				BrowserWindow.getAllWindows().some(
					(w) => w.isVisible() && w.webContents.getURL().includes(text),
				),
			query,
		);
	const idle = async () =>
		when(
			"resident without HUD or editor",
			async () =>
				!(await visible(hudUrl)) &&
				!(await visible(editorUrl)) &&
				!app.windows().some((w) => w.url().includes(hudUrl) || w.url().includes(editorUrl)),
		);
	const reopen = async () => {
		await app.evaluate(() => globalThis.qaTray.emit("click", { button: 0 }));
		const hud = await find(hudUrl);
		await when("tray restored the HUD", () => visible(hudUrl));
		return hud;
	};
	const exit = async (action) => {
		// The target page can disappear before evaluate() returns.
		void action();
		await when("Electron quit", didQuit);
	};
	try {
		let hud = await find(hudUrl);
		await when("visible startup", () => visible(hudUrl));
		await app.evaluate(({ Tray }) => {
			const original = Tray.prototype.setImage;
			Tray.prototype.setImage = function (...args) {
				globalThis.qaTray = this;
				return original.apply(this, args);
			};
		});
		await hud.evaluate(() => window.electronAPI.setUiLanguage("en"));
		assert.equal(
			await app.evaluate(() =>
				Boolean(globalThis.qaTray && !globalThis.qaTray.isDestroyed()),
			),
			true,
		);
		if (fallback) {
			await app.evaluate(({ Tray }) => {
				Tray.prototype.setImage = () => {
					throw new Error("simulated tray failure");
				};
			});
			await exit(() =>
				hud.evaluate(() => window.electronAPI.hudOverlayClose()).catch(() => undefined),
			);
			console.log("No tray: no unreachable background process");
			return;
		}
		await hud.evaluate(() => window.electronAPI.hudOverlayClose()).catch(() => undefined);
		await idle();
		hud = await reopen();
		await hud.evaluate(() => window.electronAPI.switchToEditor());
		const editor = await find(editorUrl);
		await when("editor visible", () => visible(editorUrl));
		await editor.waitForLoadState("networkidle");
		for (const running of [true, false]) {
			await editor.evaluate(async (active) => {
				window.electronAPI.setEditorExportActivity(active, !active);
				await window.electronAPI.setUiLanguage("en");
			}, running);
			await app.evaluate(({ BrowserWindow }, query) => {
				BrowserWindow.getAllWindows()
					.find((w) => w.webContents.getURL().includes(query))
					.close();
			}, editorUrl);
			await when("export kept in background", async () => !(await visible(editorUrl)));
			assert.equal(editor.isClosed(), false);
			await app.evaluate(() => globalThis.qaTray.emit("click", { button: 0 }));
			await when("tray restored the export", () => visible(editorUrl));
		}
		await editor.evaluate(() => window.electronAPI.setEditorExportActivity(false, false));
		await app.evaluate(({ dialog }) => {
			dialog.showMessageBoxSync = () => {
				globalThis.qaPrompted = true;
				return 2;
			};
		});
		await editor.evaluate(async () => {
			window.electronAPI.setHasUnsavedChanges(true);
			await window.electronAPI.setUiLanguage("en");
		});
		await app.evaluate(
			({ BrowserWindow }, query) =>
				BrowserWindow.getAllWindows()
					.find((w) => w.webContents.getURL().includes(query))
					.close(),
			editorUrl,
		);
		assert.equal(await app.evaluate(() => globalThis.qaPrompted), true);
		assert.equal(await visible(editorUrl), true);
		await editor.evaluate(async () => {
			window.electronAPI.setHasUnsavedChanges(false);
			await window.electronAPI.setUiLanguage("en");
		});
		await app.evaluate(
			({ BrowserWindow }, query) =>
				BrowserWindow.getAllWindows()
					.find((w) => w.webContents.getURL().includes(query))
					.close(),
			editorUrl,
		);
		await idle();
		hud = await reopen();
		const throttle = () =>
			app.evaluate(
				({ BrowserWindow }, query) =>
					BrowserWindow.getAllWindows()
						.find((w) => w.webContents.getURL().includes(query))
						.webContents.getBackgroundThrottling(),
				hudUrl,
			);
		if (recording) {
			await hud.evaluate(() => window.electronAPI.setRecordingState(true));
			assert.equal(await throttle(), false);
			await reopen();
		}
		await hud.evaluate(() => window.electronAPI.setRecordingFinalizing(true));
		if (recording) await hud.evaluate(() => window.electronAPI.setRecordingState(false));
		await when("throttling disabled", async () => !(await throttle()));
		await app.evaluate(({ app }) => app.quit());
		await delay(500);
		assert.equal(child.exitCode, null);
		assert.equal(await didQuit(), false);
		await hud.evaluate(() => window.electronAPI.setRecordingFinalizing(false, false));
		await when("throttling restored after failure", throttle);
		await hud.evaluate(() => window.electronAPI.setRecordingFinalizing(true));
		await when("throttling disabled again", async () => !(await throttle()));
		await app.evaluate(({ app }) => app.quit());
		await delay(500);
		assert.equal(child.exitCode, null);
		assert.equal(await didQuit(), false);
		await exit(() =>
			hud
				.evaluate(() => window.electronAPI.setRecordingFinalizing(false, true))
				.catch(() => undefined),
		);
		console.log(
			"HUD and editor standby, tray restore, unsaved cancellation, throttling and deferred quit passed",
		);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			// On Windows Playwright may launch through a wrapper. Terminate only
			// this test's own debugger session, not a user's resident app.
			try {
				process.kill(pid);
			} catch (error) {
				if (error.code !== "ESRCH") console.warn(error);
			}
			await when(
				"test process exit",
				() => child.exitCode !== null || child.signalCode !== null,
			);
		}
	}
}
try {
	await run(false);
	if (process.platform !== "darwin") await run(true);
} finally {
	await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
