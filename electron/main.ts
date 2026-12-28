import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	app,
	BrowserWindow,
	desktopCapturer,
	dialog,
	webContents as electronWebContents,
	ipcMain,
	Menu,
	nativeImage,
	session,
	shell,
	systemPreferences,
	Tray,
} from "electron";
import { BACKGROUND_RUN_SETTING_KEY, backgroundRunEnabled } from "../src/lib/backgroundRun";
import { pinUserDataPath } from "./appPaths";
import { readAppSetting } from "./appSettingsStore";
import { readStartupPreferences, shouldStartMinimizedOnLaunch } from "./autoLaunch";
import { setCaptureAwake } from "./captureAwake";
import { showCursor } from "./cursorHider";
import { watchDecodePressure } from "./decodeLoad";
import { configureDecodeMonitor } from "./exportScheduling";
import { getGpuSwitches } from "./gpuSwitches";
import { recoverAbandonedExportTemps } from "./ipc/export/exportTempJournal";
import {
	cleanupAllExportStreams,
	cleanupNativeVideoExportSessions,
	getSelectedSourceId,
	killWindowsCaptureProcess,
	registerIpcHandlers,
} from "./ipc/handlers";
import { setProjectDialogLanguage } from "./ipc/project/recoveryDialog";
import { clearRecordingTrashUndo } from "./ipc/recording/library";
import { captureScreenshotFromGlobalShortcut } from "./ipc/register/screenshot";
import { readScreenshotPreferences } from "./ipc/settings/screenshotPreferencesStore";
import { getRecordingsDir } from "./ipc/utils";
import { ensureMediaServer } from "./mediaServer";
import { hardenWebContentsNavigation, shouldHardenWebContentsType } from "./navigationPolicy";
import {
	resolveCaptureSource,
	shouldGrantDisplayCapture,
	shouldGrantMediaPermission,
} from "./permissionPolicy";
import { bindPreviewAwake, deferFullscreenQuit, setEditorActivity } from "./previewAwake";
import { decideRendererCrashRecovery, type RendererCrashRecord } from "./rendererCrashRecovery";
import { ensurePackagedRendererServer, getPackagedRendererBaseUrl } from "./rendererServer";
import {
	registerScreenshotGlobalShortcut,
	unregisterScreenshotGlobalShortcut,
} from "./screenshotShortcut";
import {
	decideStartupVisibility,
	describeStartupVisibility,
	getWindowTypeFromUrl,
	type StartupWindowSnapshot,
} from "./startupVisibility";
import { registerSynchronousAppSettingHandlers } from "./synchronousIpcBootstrap";
import { buildTrayMenuTemplate, normalizeUiLanguage, trayLabels } from "./trayMenu";
import {
	checkForAppUpdates,
	deferUpdateReminder,
	dismissUpdateToast,
	downloadAvailableUpdate,
	getCurrentUpdateToastPayload,
	getExperimentalUpdatesEnabled,
	getUpdaterLogPath,
	getUpdateStatusSummary,
	installDownloadedUpdateNow,
	previewNativeUpdateDialog,
	previewUpdateToast,
	setExperimentalUpdatesEnabled,
	setupAutoUpdates,
	skipAvailableUpdateVersion,
} from "./updater";
import {
	beginHudCaptureProtection,
	createEditorWindow,
	createHudOverlayWindow,
	createSourceSelectorWindow,
	getHudOverlayFramePresented,
	getHudOverlayWindow,
	getUpdateToastWindow,
	hideUpdateToastWindow,
	isHudOverlayMousePassthroughSupported,
	reassertHudOverlayMousePassthrough as reassertHudOverlayMouseState,
	setHudOverlayRecordingActive,
	showUpdateToastWindow,
} from "./windows";

// Reapply the same profile resolution used by modules during import.
pinUserDataPath();

const electronMainDir = path.dirname(fileURLToPath(import.meta.url));
const IS_SMOKE_EXPORT = process.env.RECORDLY_SMOKE_EXPORT === "1";

/**
 * Remote debugging for the end-to-end suite (`npm run test:e2e`).
 *
 * Chromium 132+ rejects `--remote-debugging-port` passed on the command line, so
 * Playwright's `_electron.launch()` cannot attach to this app any more. The
 * suite spawns the binary with `ELECTRON_CDP_PORT` set and connects over CDP
 * instead, which only works if the switch is registered through Electron's own
 * API before the app is ready. Inert unless the variable is set, and never
 * active in a packaged build.
 */
const e2eCdpPort = process.env.ELECTRON_CDP_PORT;
if (e2eCdpPort && !app.isPackaged) {
	app.commandLine.appendSwitch("remote-debugging-port", e2eCdpPort);
}

function ignoreBrokenConsolePipe(stream: NodeJS.WritableStream | undefined) {
	stream?.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code === "EPIPE" || error.code === "EIO") {
			return;
		}
		throw error;
	});
}

ignoreBrokenConsolePipe(process.stdout);
ignoreBrokenConsolePipe(process.stderr);

// `ignore-gpu-blocklist` is deliberately NOT set: forcing GPU rasterization on
// drivers Chromium has blocklisted is a documented source of compositor hangs,
// visual corruption and desktop-wide stutter. Machines whose drivers are fine
// are unaffected by leaving the blocklist in place, and machines whose drivers
// are not now fall back to the software path instead of misbehaving.
app.commandLine.appendSwitch("enable-unsafe-webgpu");
app.commandLine.appendSwitch("enable-gpu-rasterization");

// Chromium 132+ refuses WebGL on SwiftShader unless this is set explicitly, so a
// machine without a usable GPU (virtual machines, remote desktops, blocklisted
// drivers) ends up with no WebGL at all. Every export pipeline renders through
// Pixi, so that machine could not export anything at all. Allowing the software
// fallback keeps exports working there at software speed; a real GPU still takes
// precedence whenever one is available.
app.commandLine.appendSwitch("enable-unsafe-swiftshader");

app.on("web-contents-created", (_event, contents) => {
	if (!shouldHardenWebContentsType(contents.getType())) {
		return;
	}

	hardenWebContentsNavigation(contents, (url) => shell.openExternal(url));
});

function configureGpuAccelerationSwitches() {
	const { useAngle, useGl, disableFeatures, enableFeatures } = getGpuSwitches(
		process.platform,
		process.env,
	);
	if (useAngle) {
		app.commandLine.appendSwitch("use-angle", useAngle);
	}
	if (useGl) {
		app.commandLine.appendSwitch("use-gl", useGl);
	}
	if (disableFeatures && disableFeatures.length > 0) {
		app.commandLine.appendSwitch("disable-features", disableFeatures.join(","));
	}
	if (enableFeatures && enableFeatures.length > 0) {
		app.commandLine.appendSwitch("enable-features", enableFeatures.join(","));
	}
}

async function logSmokeExportGpuDiagnostics() {
	if (!IS_SMOKE_EXPORT) {
		return;
	}

	try {
		console.log("[smoke-export] GPU feature status", JSON.stringify(app.getGPUFeatureStatus()));
		console.log("[smoke-export] GPU info", JSON.stringify(await app.getGPUInfo("basic")));
	} catch (error) {
		console.warn("[smoke-export] Failed to read GPU diagnostics:", error);
	}
}

configureGpuAccelerationSwitches();

// DELIBERATE — must run synchronously at import time, before any window exists.
// The preload's `getAppSetting`/`setAppSetting` bridges are *synchronous*
// (`ipcRenderer.sendSync`), and the renderer reads persisted preferences during
// its first render. A synchronous IPC that arrives before its `ipcMain.on`
// listener is registered is answered with nothing: Chromium logs
// "called ipcRenderer.sendSync() ... without listeners", the renderer wedges,
// and the window never presents a frame again — Electron still reports
// `isVisible: true`, but `capturePage()` rejects with `UnknownVizError` and the
// user sees an invisible app. Registering the channels here, rather than inside
// the async `app.whenReady()` body, removes that race entirely.
// See electron/synchronousIpcBootstrap.ts for the full analysis.
registerSynchronousAppSettingHandlers();

async function ensureRecordingsDir() {
	try {
		// Resolving runs the one-time move into the visible Videos folder.
		const recordingsDir = await getRecordingsDir();
		await fs.mkdir(recordingsDir, { recursive: true });
		console.log("RECORDINGS_DIR:", recordingsDir);
		console.log("User Data Path:", app.getPath("userData"));
	} catch (error) {
		console.error("Failed to create recordings directory:", error);
	}
}

// The built directory structure
//
// ├─┬─┬ dist
// │ │ └── index.html
// │ │
// │ ├─┬ dist-electron
// │ │ ├── main.js
// │ │ └── preload.mjs
// │
process.env.APP_ROOT = path.join(electronMainDir, "..");

// Use ['ENV_NAME'] avoid vite:define plugin - Vite@2.x
export const VITE_DEV_SERVER_URL = process.env["VITE_DEV_SERVER_URL"];
export const MAIN_DIST = path.join(process.env.APP_ROOT, "dist-electron");
export const RENDERER_DIST = path.join(process.env.APP_ROOT, "dist");
const IS_DEV = Boolean(VITE_DEV_SERVER_URL);

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
	? path.join(process.env.APP_ROOT, "public")
	: RENDERER_DIST;

function getTrustedCaptureDocumentBaseUrls(): string[] {
	const trustedUrls = [pathToFileURL(path.join(RENDERER_DIST, "index.html")).href];

	if (VITE_DEV_SERVER_URL) {
		trustedUrls.push(VITE_DEV_SERVER_URL);
	}

	const packagedRendererBaseUrl = getPackagedRendererBaseUrl();
	if (packagedRendererBaseUrl) {
		trustedUrls.push(new URL("/", packagedRendererBaseUrl).href);
	}

	return trustedUrls;
}

function isHudWebContents(webContents: Electron.WebContents | null): boolean {
	if (!webContents || webContents.isDestroyed()) {
		return false;
	}

	const hudWindow = getHudOverlayWindow();
	return Boolean(hudWindow && hudWindow.webContents === webContents);
}

// Window references
let mainWindow: BrowserWindow | null = null;
let sourceSelectorWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayContextMenu: Menu | null = null;
let selectedSourceName = "";
/** True between `set-recording-state(true)` and `(false)`; guards the quit path. */
let isRecordingActive = false;
let isRecordingFinalizing = false;
let closeHudAfterSave = false;
/** Set by "stop recording and quit" so the quit happens once the file is finished. */
let quitAfterStoppingRecording = false;
/** The app language, reported by the renderer; used for the tray menu labels. */
let uiLanguage: string = "en";
let editorHasUnsavedChanges = false;
let isForceClosing = false;
let isAppQuitting = false;
let editorSurfaceReleaseUntil = 0;
let exitingEditorPid = 0;
let isCreatingMainWindow = false;
let isCreatingEditorWindow = false;
// "Start minimized" is honored for the whole process lifetime. The HUD overlay
// (owned by electron/windows.ts) always shows itself once its renderer is ready,
// so the main process intercepts that show and keeps the window hidden until the
// user explicitly asks for it (tray, second launch, dock activation). The grace
// window ignores the activation macOS emits as part of the launch itself.
let startMinimizedLaunchActive = false;
let startMinimizedRevealAllowedAt = 0;
const shouldEnforceSingleInstanceLock = !IS_DEV;
const hasSingleInstanceLock = shouldEnforceSingleInstanceLock
	? app.requestSingleInstanceLock()
	: true;

if (!hasSingleInstanceLock) {
	app.quit();
}

function closeEditorWindowBypassingUnsavedPrompt(window: BrowserWindow | null) {
	if (!window || window.isDestroyed()) {
		return;
	}

	if (isEditorWindow(window)) {
		isForceClosing = true;
		editorHasUnsavedChanges = false;
	}
	window.close();
}

function closeEditorWindowToHud(window: BrowserWindow | null) {
	if (!window || window.isDestroyed()) {
		return;
	}

	if (enterStandby()) {
		closeEditorWindowBypassingUnsavedPrompt(window);
		return;
	}
	// The HUD renderer normally remains hidden while the editor is open so
	// recording finalization can continue. Restore that HUD before destroying
	// the editor, keeping Recordly in its ready-to-record state on the taskbar.
	window.hide();
	if (mainWindow === window) {
		mainWindow = null;
	}
	createWindow();
	closeEditorWindowBypassingUnsavedPrompt(window);
}

function restoreWindowSafely(window: BrowserWindow | null) {
	if (!window || window.isDestroyed()) {
		return;
	}

	if (!isEditorWindow(window) && process.platform === "win32") {
		showHudOverlayFromTray();
		return;
	}

	if (window.isMinimized()) {
		window.restore();
	}

	if (!window.isVisible()) {
		window.show();
	}

	window.moveTop();
	window.focus();
}

function getExistingEditorWindow(): BrowserWindow | null {
	return (
		BrowserWindow.getAllWindows().find(
			(window) => !window.isDestroyed() && isEditorWindow(window),
		) ?? null
	);
}

// Tray Icons (lazily created after app is ready to avoid accessing Electron APIs too early)
let defaultTrayIcon: ReturnType<typeof getTrayIcon> | null = null;
let recordingTrayIcon: ReturnType<typeof getTrayIcon> | null = null;

function getPlatformAppIconFilename(size: 32 | 128 | 512) {
	const baseName = process.platform === "darwin" ? "recordlymac" : "recordly";
	return `app-icons/${baseName}-${size}.png`;
}

function getDefaultTrayIcon() {
	if (!defaultTrayIcon) {
		defaultTrayIcon = getTrayIcon(getPlatformAppIconFilename(32));
	}
	return defaultTrayIcon;
}

function getRecordingTrayIcon() {
	if (!recordingTrayIcon) {
		recordingTrayIcon = getTrayIcon("rec-button.png");
	}
	return recordingTrayIcon;
}

function showHudOverlayFromTray() {
	const updateToast = getUpdateToastWindow();
	if (updateToast?.isVisible()) {
		updateToast.show();
		updateToast.moveTop();
		updateToast.focus();
		return true;
	}

	const hud = getHudOverlayWindow();
	if (!hud) {
		return false;
	}

	if (hud.isMinimized()) {
		hud.restore();
	}

	if (process.platform === "win32" && isHudOverlayMousePassthroughSupported()) {
		hud.showInactive();
		hud.moveTop();
		reassertHudOverlayMouseState();
		return true;
	}

	hud.show();
	hud.moveTop();
	hud.focus();
	return true;
}

const editorExports = new WeakMap<BrowserWindow, { running: boolean; pending: boolean }>();
ipcMain.on("editor-export-activity", (event, running: boolean, pending: boolean) => {
	const editor = getExistingEditorWindow();
	if (
		!editor ||
		editor.webContents !== event.sender ||
		typeof running !== "boolean" ||
		typeof pending !== "boolean"
	)
		return;
	editorExports.set(editor, { running, pending });
	setEditorActivity(editor, "export", running);
});

ipcMain.on("set-has-unsaved-changes", (_event, hasChanges: boolean) => {
	if (getExistingEditorWindow()?.webContents !== _event.sender) return;
	editorHasUnsavedChanges = hasChanges;
});

function beginStartMinimizedLaunch(startMinimized: boolean) {
	startMinimizedLaunchActive = startMinimized;
	startMinimizedRevealAllowedAt = Date.now() + 5000;
}

/** Explicit "show Recordly" requests end the start-minimized state. */
function revealAfterStartMinimized() {
	startMinimizedLaunchActive = false;
}

function keepWindowHiddenWhileStartingMinimized(window: BrowserWindow) {
	if (!startMinimizedLaunchActive) {
		return;
	}

	window.on("show", () => {
		if (startMinimizedLaunchActive && !window.isDestroyed()) {
			window.hide();
		}
	});
}

function createWindow() {
	if (!app.isReady()) {
		void app.whenReady().then(() => {
			if (!mainWindow || mainWindow.isDestroyed()) {
				createWindow();
			}
		});
		return;
	}

	if (isCreatingMainWindow) {
		return;
	}

	if (mainWindow && !mainWindow.isDestroyed()) {
		restoreWindowSafely(mainWindow);
		return;
	}

	const existingHudWindow = getHudOverlayWindow();
	if (existingHudWindow) {
		mainWindow = existingHudWindow;
		restoreWindowSafely(existingHudWindow);
		return;
	}

	isCreatingMainWindow = true;
	const createdHudWindow = createHudOverlayWindow();
	mainWindow = createdHudWindow;
	keepWindowHiddenWhileStartingMinimized(createdHudWindow);
	createdHudWindow.once("closed", () => {
		if (mainWindow === createdHudWindow) {
			mainWindow = null;
		}
	});

	// The HUD renderer owns the recording controls, so its death must not leave a
	// half-written take behind: the capture helper is stopped (which finalizes what
	// reached the disk) and the window is reloaded, bounded so a crash loop cannot
	// spin. The capture itself lives in this process, so nothing else is lost.
	let hudCrashHistory: RendererCrashRecord[] = [];
	createdHudWindow.webContents.on("render-process-gone", (_event, details) => {
		console.error("[hud-window] render-process-gone", details);

		if (isRecordingActive || isRecordingFinalizing) {
			console.warn("[hud-window] stopping the active recording after the renderer died");
			isRecordingActive = false;
			isRecordingFinalizing = false;
			quitAfterStoppingRecording = false;
			closeHudAfterSave = false;
			syncCaptureAwake();
			killWindowsCaptureProcess();
			destroyRecordingTrayIfUnused();
		}

		const decision = decideRendererCrashRecovery({
			history: hudCrashHistory,
			now: Date.now(),
			reason: details.reason,
		});
		hudCrashHistory = decision.history;
		if (decision.reload && !createdHudWindow.isDestroyed()) {
			createdHudWindow.webContents.reload();
		}
	});

	isCreatingMainWindow = false;
}

/**
 * Cold-launch visibility watchdog.
 *
 * The HUD overlay is Recordly's only cold-launch surface, and it is a
 * transparent always-on-top window: if its renderer never presents a frame (a
 * compositor that cannot present a transparent surface, a renderer that dies
 * during startup, a chunk that fails to load) the process keeps running with a
 * taskbar entry and *nothing on screen*. The owner's bug report is exactly that.
 *
 * The watchdog closes that hole: if no window is visible shortly after launch it
 * asks the HUD to show itself, and if that still does not produce a visible
 * window it opens the editor window, which is a normal opaque window. Either way
 * a cold launch ends with something the user can see and interact with.
 *
 * Logging goes through `console.error` on purpose: the production renderer build
 * strips `console.log`/`console.debug` (`drop_console` in vite.config.ts), so a
 * "loud" startup diagnostic has to use warn/error to survive into the shipped
 * app.
 */
const STARTUP_VISIBILITY_TICK_MS = 1500;
let startupVisibilityWatchdog: NodeJS.Timeout | null = null;

function snapshotWindowsForVisibility(): StartupWindowSnapshot[] {
	return BrowserWindow.getAllWindows().map((window) => ({
		windowType: window.isDestroyed()
			? "unknown"
			: getWindowTypeFromUrl(window.webContents.getURL()),
		visible: !window.isDestroyed() && window.isVisible(),
		destroyed: window.isDestroyed(),
		// Reported by the early frame probe in electron/windows.ts. It stays
		// `undefined` until that probe has run, so "not probed yet" is never read
		// as "broken" and a healthy HUD is never downgraded.
		framePresented:
			!window.isDestroyed() && window === getHudOverlayWindow()
				? (getHudOverlayFramePresented() ?? undefined)
				: undefined,
	}));
}

function stopStartupVisibilityWatchdog() {
	if (startupVisibilityWatchdog) {
		clearInterval(startupVisibilityWatchdog);
		startupVisibilityWatchdog = null;
	}
}

export function startColdLaunchVisibilityWatchdog() {
	if (startupVisibilityWatchdog) {
		return;
	}

	// "Start minimized" is a deliberate choice and the tray icon is the
	// documented way back to the UI, so do not override it where a tray exists.
	if (startMinimizedLaunchActive) {
		return;
	}

	const startedAt = Date.now();
	let hudShowAttempted = false;

	const tick = () => {
		const elapsedMs = Date.now() - startedAt;
		const input = {
			windows: snapshotWindowsForVisibility(),
			elapsedMs,
			hudShowAttempted,
		};
		const action = decideStartupVisibility(input);

		if (action === "wait") {
			return;
		}

		console.warn(`[startup] ${describeStartupVisibility(action, input)}`);

		if (action === "none") {
			stopStartupVisibilityWatchdog();
			return;
		}

		if (action === "show-hud") {
			hudShowAttempted = true;
			if (!showHudOverlayFromTray()) {
				console.error(
					"[startup] No visible window and no HUD overlay to show; opening the editor window instead.",
				);
				stopStartupVisibilityWatchdog();
				createEditorWindowWrapper();
			}
			return;
		}

		stopStartupVisibilityWatchdog();
		createEditorWindowWrapper();
	};

	startupVisibilityWatchdog = setInterval(tick, STARTUP_VISIBILITY_TICK_MS);
	// The watchdog must never be the reason the process stays alive.
	startupVisibilityWatchdog.unref?.();
}

function focusOrCreateMainWindow() {
	if (!app.isReady()) {
		void app.whenReady().then(() => {
			focusOrCreateMainWindow();
		});
		return;
	}

	if (startMinimizedLaunchActive) {
		if (Date.now() < startMinimizedRevealAllowedAt) {
			// macOS emits `activate` while the app is still launching; ignoring it
			// keeps "start minimized" working for the launch it was set up for.
			return;
		}

		revealAfterStartMinimized();
	}

	const updateToast = getUpdateToastWindow();
	if (updateToast?.isVisible()) {
		updateToast.show();
		updateToast.moveTop();
		updateToast.focus();
		return;
	}

	if (!mainWindow || mainWindow.isDestroyed()) {
		const existingHud = getHudOverlayWindow();
		if (existingHud && !existingHud.isDestroyed()) {
			mainWindow = existingHud;
		} else {
			createWindow();
			return;
		}
	}

	if (mainWindow && !mainWindow.isDestroyed()) {
		// On Linux/Wayland, focus() often doesn't take effect (compositor ignores it). Apps like Telegram
		// work because they receive an XDG activation token via StatusNotifierItem.ProvideXdgActivationToken;
		// Electron's tray doesn't handle that yet. Workaround: destroy and recreate the HUD so the new
		// window gets focus (creation path works). Only for HUD, not editor.
		if (
			process.platform === "linux" &&
			!isRecordingActive &&
			!isRecordingFinalizing &&
			!mainWindow.isFocused() &&
			!isEditorWindow(mainWindow)
		) {
			const win = mainWindow;
			mainWindow = null;
			win.once("closed", () => createWindow());
			win.destroy();
			return;
		}

		// On Win32 with mouse passthrough enabled (Win11+), calling
		// show/moveTop/focus on the transparent HUD overlay permanently corrupts
		// setIgnoreMouseEvents forwarding, making it click-through.  Only focus
		// the editor window; the HUD is alwaysOnTop so it doesn't need explicit
		// focus.  On Win10 (passthrough disabled), the HUD is always interactive
		// and can be safely shown/restored.
		if (
			process.platform === "win32" &&
			!isEditorWindow(mainWindow) &&
			isHudOverlayMousePassthroughSupported()
		) {
			showHudOverlayFromTray();
			return;
		}

		mainWindow.show();
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.moveTop();
		mainWindow.focus();
	}
}

function isEditorWindow(window: BrowserWindow) {
	return window.webContents.getURL().includes("windowType=editor");
}

function sendEditorMenuAction(
	channel: "menu-load-project" | "menu-save-project" | "menu-save-project-as",
) {
	let targetWindow = BrowserWindow.getFocusedWindow() ?? mainWindow;

	if (!targetWindow || targetWindow.isDestroyed() || !isEditorWindow(targetWindow)) {
		createEditorWindowWrapper();
		targetWindow = mainWindow;
		if (!targetWindow || targetWindow.isDestroyed()) return;

		targetWindow.webContents.once("did-finish-load", () => {
			if (!targetWindow || targetWindow.isDestroyed()) return;
			targetWindow.webContents.send(channel);
		});
		return;
	}

	targetWindow.webContents.send(channel);
}

/**
 * Ask the editor window to show its in-app About surface. Unlike the project
 * menu actions this also has to work when an editor window already exists but is
 * not focused, because loading is finished and `did-finish-load` will not fire
 * again — in that case the channel is delivered immediately.
 */
function sendEditorAboutAction() {
	const channel = "menu-about";
	const focusedWindow = BrowserWindow.getFocusedWindow();

	if (focusedWindow && !focusedWindow.isDestroyed() && isEditorWindow(focusedWindow)) {
		focusedWindow.webContents.send(channel);
		return;
	}

	const existingEditorWindow = getExistingEditorWindow();
	if (existingEditorWindow) {
		mainWindow = existingEditorWindow;
		restoreWindowSafely(existingEditorWindow);
		existingEditorWindow.webContents.send(channel);
		return;
	}

	createEditorWindowWrapper();
	const targetWindow = mainWindow;
	if (!targetWindow || targetWindow.isDestroyed()) return;

	targetWindow.webContents.once("did-finish-load", () => {
		if (!targetWindow.isDestroyed()) targetWindow.webContents.send(channel);
	});
}

function setupApplicationMenu() {
	const isMac = process.platform === "darwin";
	const template: Electron.MenuItemConstructorOptions[] = [];
	if (isMac) {
		template.push({
			label: app.name,
			submenu: [
				{
					label: "About OraxRecordly",
					click: () => sendEditorAboutAction(),
				},
				{ type: "separator" },
				{ role: "services" },
				{ type: "separator" },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ role: "unhide" },
				{ type: "separator" },
				{ role: "quit" },
			],
		});
	}

	template.push(
		{
			label: "File",
			submenu: [
				{
					label: "Open Projects…",
					accelerator: "CmdOrCtrl+O",
					click: () => sendEditorMenuAction("menu-load-project"),
				},
				{
					label: "Save Project…",
					accelerator: "CmdOrCtrl+S",
					click: () => sendEditorMenuAction("menu-save-project"),
				},
				{
					label: "Save Project As…",
					accelerator: "CmdOrCtrl+Shift+S",
					click: () => sendEditorMenuAction("menu-save-project-as"),
				},
				...(isMac
					? []
					: [
							{ type: "separator" as const },
							{ role: "quit" as const, accelerator: "CmdOrCtrl+Q" },
						]),
			],
		},
		{
			label: "Edit",
			submenu: [
				{ role: "undo" },
				{ role: "redo" },
				{ type: "separator" },
				{ role: "cut" },
				{ role: "copy" },
				{ role: "paste" },
				{ role: "selectAll" },
			],
		},
		{
			label: "View",
			submenu: [
				// Reload bypasses the close/save handlers. Keep the shortcuts out
				// of packaged builds and never reload a busy development session.
				...(VITE_DEV_SERVER_URL && !app.isPackaged
					? [false, true].map((force) => ({
							label: force ? "Force Reload" : "Reload",
							accelerator: force ? "CmdOrCtrl+Shift+R" : "CmdOrCtrl+R",
							click: () => {
								if (isRecordingActive || isRecordingFinalizing) return;
								const contents = BrowserWindow.getFocusedWindow()?.webContents;
								if (force) contents?.reloadIgnoringCache();
								else contents?.reload();
							},
						}))
					: []),
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{
			label: "Window",
			submenu: isMac
				? [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }]
				: [{ role: "minimize" }, { role: "close" }],
		},
		{
			label: "Help",
			submenu: [
				{
					label: "Check for Updates…",
					click: () => {
						void checkForAppUpdates(getUpdateDialogWindow, { manual: true });
					},
				},
				{ type: "separator" },
				{
					label: "About OraxRecordly",
					click: () => sendEditorAboutAction(),
				},
			],
		},
	);

	const menu = Menu.buildFromTemplate(template);
	Menu.setApplicationMenu(menu);
}

function isPrimaryTrayClick(event: unknown) {
	const button =
		event && typeof event === "object" && "button" in event
			? (event as { button?: number | string }).button
			: undefined;
	return button === undefined || button === 0 || button === "left";
}

function createTray() {
	const icon = getDefaultTrayIcon();
	if (icon.isEmpty()) throw new Error("Missing notification area icon");
	tray = new Tray(icon);
	tray.on("click", (event) => {
		if (process.platform === "win32" && !isPrimaryTrayClick(event)) {
			return;
		}

		if (isRecordingActive) {
			revealAfterStartMinimized();
			if (!showHudOverlayFromTray()) {
				focusOrCreateMainWindow();
			}
			return;
		}

		revealAfterStartMinimized();
		focusOrCreateMainWindow();
	});

	if (process.platform === "win32") {
		tray.on("right-click", () => {
			if (!tray || !trayContextMenu) {
				return;
			}

			tray.popUpContextMenu(trayContextMenu);
		});
		return;
	}

	tray.on("double-click", () => focusOrCreateMainWindow());
}

function shouldUseTray() {
	// macOS and Windows expose Recordly through their Dock/taskbar. Keep the
	// tray entry only on Linux, where it remains the primary app entry point.
	return process.platform === "linux";
}

/**
 * Whether the app is set to keep running after its windows are closed.
 *
 * The preference is written by the renderer into the shared app settings file,
 * which this process reads directly, so the behaviour survives a restart without
 * any extra plumbing.
 */
function isBackgroundRunEnabled() {
	return backgroundRunEnabled(readAppSetting(BACKGROUND_RUN_SETTING_KEY));
}

function ensureTray() {
	try {
		if (!tray || tray.isDestroyed()) createTray();
		updateTrayMenu(isRecordingActive);
		return true;
	} catch (error) {
		console.warn("[tray] Cannot provide a restore control", error);
		if (tray && !tray.isDestroyed()) tray.destroy();
		tray = null;
		trayContextMenu = null;
		return false;
	}
}

function enterStandby() {
	if (IS_SMOKE_EXPORT || isAppQuitting || !isBackgroundRunEnabled() || !ensureTray()) {
		return false;
	}
	stopStartupVisibilityWatchdog();
	const hud = getHudOverlayWindow();
	if (hud) {
		if (isRecordingActive || isRecordingFinalizing) hud.hide();
		else hud.close();
	}
	return true;
}

function syncCaptureAwake() {
	const busy = isRecordingActive || isRecordingFinalizing;
	setCaptureAwake(busy);
	const hud = getHudOverlayWindow();
	if (hud && !hud.webContents.isDestroyed()) hud.webContents.setBackgroundThrottling(!busy);
}

function stopFromTray() {
	const hud = getHudOverlayWindow();
	if (hud && !hud.webContents.isDestroyed() && !isRecordingFinalizing) {
		hud.webContents.send("stop-recording-from-tray");
	}
}

// Register on all HUD instances, including the opaque replacement created by
// the compositor watchdog. Never destroy the renderer that owns a live take.
app.on("browser-window-created", (_event, window) => {
	window.on("close", (event) => {
		if (window !== getHudOverlayWindow() || isAppQuitting) return;
		stopStartupVisibilityWatchdog();
		if (isRecordingActive || isRecordingFinalizing) {
			event.preventDefault();
			if (isRecordingFinalizing) closeHudAfterSave = true;
			if (ensureTray()) window.hide();
		}
	});
});

function finishCaptureTransition() {
	syncCaptureAwake();
	if (isRecordingActive || isRecordingFinalizing) return;
	destroyRecordingTrayIfUnused();
	if (quitAfterStoppingRecording) {
		quitAfterStoppingRecording = false;
		app.quit();
		return;
	}
	if (closeHudAfterSave) {
		closeHudAfterSave = false;
		getHudOverlayWindow()?.close();
	} else {
		restoreWindowSafely(mainWindow);
	}
}

/**
 * Whether the notification area should hold an entry **while recording**.
 *
 * On Windows the app has no permanent tray entry, so a recording used to make
 * the window disappear with nothing left to click. During a recording the app
 * now moves into the hidden-icons area instead: the desktop stays clean, the
 * live state is visible in the tray, and stopping is one click away. The entry
 * is removed again as soon as the recording ends.
 */
function shouldShowRecordingTray() {
	return process.platform === "linux" || process.platform === "win32";
}

/** Reset the menu on all platforms and remove temporary recording-only icons. */
function destroyRecordingTrayIfUnused() {
	if (!tray) {
		return;
	}

	// A resident app keeps its entry: it is the only way back in after the windows
	// are closed, so only the recording menu is taken down here.
	if (shouldUseTray() || isBackgroundRunEnabled()) {
		updateTrayMenu(false);
		return;
	}

	tray.destroy();
	tray = null;
	trayContextMenu = null;
}

/** Steps the main window out of the way for the duration of a recording. */
function hideMainWindowForRecording() {
	const window = mainWindow;
	if (!window || window.isDestroyed() || !window.isVisible()) {
		return;
	}

	// Hidden, never destroyed: the renderer keeps running and the window is
	// restored untouched when the recording ends.
	window.hide();
}

/** Never start hidden unless tray creation actually succeeded. */
function canStartMinimizedWithoutStrandingTheUser(startMinimizedRequested: boolean) {
	if (!startMinimizedRequested || (tray && !tray.isDestroyed())) {
		return startMinimizedRequested;
	}

	console.warn(
		`[startup] Ignoring "start minimized" on ${process.platform}: this platform has no tray icon to restore the UI from, so the launch stays visible.`,
	);
	return false;
}

function getPublicAssetPath(filename: string) {
	return path.join(process.env.VITE_PUBLIC || RENDERER_DIST, filename);
}

function getAppImage(filename: string) {
	return nativeImage.createFromPath(getPublicAssetPath(filename));
}

function getTrayIcon(filename: string) {
	return getAppImage(filename).resize({
		width: 24,
		height: 24,
		quality: "best",
	});
}

function syncDockIcon() {
	if (process.platform !== "darwin" || !app.dock) {
		return;
	}

	const dockIcon = getAppImage(getPlatformAppIconFilename(512));
	if (!dockIcon.isEmpty()) {
		app.dock.setIcon(dockIcon);
	}
}

function sendUpdateToastToWindows(channel: "update-toast-state", payload: unknown) {
	if (process.platform !== "darwin") {
		return false;
	}

	if (!payload) {
		const existingWindow = getUpdateToastWindow();
		if (existingWindow) {
			existingWindow.webContents.send(channel, null);
		}
		hideUpdateToastWindow();
		return true;
	}

	const toastWindow = showUpdateToastWindow();
	const sendPayload = () => {
		toastWindow.webContents.send(channel, payload);
		showUpdateToastWindow();
	};

	if (toastWindow.webContents.isLoadingMainFrame()) {
		toastWindow.webContents.once("did-finish-load", sendPayload);
	} else {
		sendPayload();
	}

	return true;
}

function getUpdateDialogWindow() {
	const focusedWindow = BrowserWindow.getFocusedWindow();
	if (focusedWindow && !focusedWindow.isDestroyed()) {
		return focusedWindow;
	}

	if (mainWindow && !mainWindow.isDestroyed()) {
		return mainWindow;
	}

	return getHudOverlayWindow();
}

ipcMain.handle("install-downloaded-update", () => {
	installDownloadedUpdateNow(sendUpdateToastToWindows);
	return { success: true };
});

ipcMain.handle("download-available-update", (_event, installAfterDownload?: boolean) => {
	return downloadAvailableUpdate(sendUpdateToastToWindows, {
		installAfterDownload: Boolean(installAfterDownload),
	});
});

ipcMain.handle("defer-downloaded-update", (_event, delayMs?: number) => {
	return deferUpdateReminder(getUpdateDialogWindow, sendUpdateToastToWindows, delayMs);
});

ipcMain.handle("dismiss-update-toast", () => {
	return dismissUpdateToast(getUpdateDialogWindow, sendUpdateToastToWindows);
});

ipcMain.handle("skip-update-version", () => {
	return skipAvailableUpdateVersion(sendUpdateToastToWindows);
});

ipcMain.handle("get-current-update-toast-payload", () => {
	return getCurrentUpdateToastPayload();
});

ipcMain.handle("get-update-status-summary", () => {
	return getUpdateStatusSummary();
});

ipcMain.handle("get-experimental-updates-enabled", () => {
	return getExperimentalUpdatesEnabled();
});

ipcMain.handle("set-experimental-updates-enabled", async (_event, enabled: unknown) => {
	if (typeof enabled !== "boolean") {
		return { success: false, enabled: getExperimentalUpdatesEnabled() };
	}

	try {
		const savedValue = setExperimentalUpdatesEnabled(enabled);
		await checkForAppUpdates(getUpdateDialogWindow);
		return { success: true, enabled: savedValue };
	} catch (error) {
		console.error("Failed to update experimental updates preference:", error);
		return {
			success: false,
			enabled: getExperimentalUpdatesEnabled(),
			error: String(error),
		};
	}
});

ipcMain.handle("preview-update-toast", async () => {
	if (process.platform !== "darwin") {
		await previewNativeUpdateDialog(getUpdateDialogWindow);
		return { success: true };
	}

	return { success: previewUpdateToast(sendUpdateToastToWindows) };
});

ipcMain.handle("check-for-app-updates", async () => {
	await checkForAppUpdates(getUpdateDialogWindow, { manual: true });
	return { success: true, logPath: getUpdaterLogPath() };
});

function updateTrayMenu(recording: boolean = false) {
	if (!tray) return;
	const trayIcon = recording ? getRecordingTrayIcon() : getDefaultTrayIcon();
	const labels = trayLabels(uiLanguage);
	const trayToolTip = recording ? labels.recordingTooltip(selectedSourceName) : labels.tooltip;
	const reveal = () => {
		revealAfterStartMinimized();
		if (isRecordingActive && showHudOverlayFromTray()) return;
		focusOrCreateMainWindow();
	};
	const menuTemplate = buildTrayMenuTemplate({
		language: uiLanguage,
		recording,
		runsInBackground: isBackgroundRunEnabled(),
		actions: {
			open: reveal,
			showControls: reveal,
			stopRecording: stopFromTray,
			stopAndQuit: () => app.quit(),
			quit: () => {
				app.quit();
			},
		},
	});
	const menu = Menu.buildFromTemplate(menuTemplate as Electron.MenuItemConstructorOptions[]);
	trayContextMenu = menu;
	tray.setImage(trayIcon);
	tray.setToolTip(trayToolTip);
	if (process.platform !== "win32") {
		tray.setContextMenu(menu);
	}
}

function createEditorWindowWrapper() {
	const existingEditorWindow = getExistingEditorWindow();
	if (existingEditorWindow) {
		mainWindow = existingEditorWindow;
		restoreWindowSafely(existingEditorWindow);
		return existingEditorWindow;
	}

	if (isCreatingEditorWindow) {
		const currentWindow = mainWindow;
		if (currentWindow && !currentWindow.isDestroyed()) {
			return currentWindow;
		}

		const currentEditorWindow = getExistingEditorWindow();
		if (currentEditorWindow) {
			mainWindow = currentEditorWindow;
			return currentEditorWindow;
		}
	}

	isCreatingEditorWindow = true;
	const previousWindow = mainWindow;
	if (previousWindow && !previousWindow.isDestroyed()) {
		const closingEditorWindow = isEditorWindow(previousWindow);

		if (closingEditorWindow) {
			closeEditorWindowBypassingUnsavedPrompt(previousWindow);
		} else {
			// It's the HUD or another window. Hide it instead of closing so background
			// tasks can finish in its renderer process.
			previousWindow.hide();
		}

		if (!closingEditorWindow) {
			isForceClosing = false;
		}
		if (mainWindow === previousWindow) {
			mainWindow = null;
		}
	}
	const editorWindow = createEditorWindow();
	if (!IS_SMOKE_EXPORT) bindPreviewAwake(editorWindow);
	mainWindow = editorWindow;
	editorHasUnsavedChanges = false;

	editorWindow.on("closed", () => {
		// On Windows the native compositor can still be releasing the last
		// submitted frame after the renderer and its webContents are gone.
		if (process.platform === "win32" && isAppQuitting && !IS_SMOKE_EXPORT) {
			editorSurfaceReleaseUntil = performance.now() + 100;
		}
		if (mainWindow === editorWindow) {
			mainWindow = null;
		}
		isCreatingEditorWindow = false;
		isForceClosing = false;
		editorHasUnsavedChanges = false;
	});

	let savePending = false;
	const finishClose = () => {
		if (isAppQuitting) {
			editorHasUnsavedChanges = false;
			// An asynchronous save cancelled the original quit request.
			setImmediate(() => app.quit());
		} else if (process.platform === "win32" || isBackgroundRunEnabled()) {
			closeEditorWindowToHud(editorWindow);
		} else {
			closeEditorWindowBypassingUnsavedPrompt(editorWindow);
		}
	};
	const onSaveDone = (event: Electron.IpcMainEvent, saved: boolean) => {
		if (editorWindow.isDestroyed() || event.sender !== editorWindow.webContents) return;
		ipcMain.off("save-before-close-done", onSaveDone);
		savePending = false;
		if (saved === true) finishClose();
		else isAppQuitting = false;
	};
	const cancelPendingSave = () => {
		if (!savePending) return;
		ipcMain.off("save-before-close-done", onSaveDone);
		savePending = false;
		isAppQuitting = false;
	};
	editorWindow.once("closed", cancelPendingSave);
	editorWindow.webContents.on("render-process-gone", cancelPendingSave);
	editorWindow.on("close", (event) => {
		if (savePending) {
			event.preventDefault();
			return;
		}
		const activity = editorExports.get(editorWindow);
		if (!IS_SMOKE_EXPORT && !isForceClosing && (activity?.running || activity?.pending)) {
			// Closing a live renderer discards the only copy of a pending render.
			// Keep it reachable through the tray until the user explicitly quits.
			if (!isAppQuitting && isBackgroundRunEnabled() && ensureTray()) {
				event.preventDefault();
				editorWindow.hide();
				return;
			}
			if (!editorWindow.isVisible()) editorWindow.show();
			const ar = uiLanguage === "ar";
			const leave = dialog.showMessageBoxSync(editorWindow, {
				type: "warning",
				defaultId: 0,
				cancelId: 0,
				buttons: ar
					? ["العودة للمحرّر", "تجاهل التصدير والإغلاق"]
					: ["Return to editor", "Discard export and close"],
				message: activity.pending
					? ar
						? "يوجد تصدير جاهز لم يُحفظ بعد."
						: "A finished export has not been saved."
					: ar
						? "سيؤدي الإغلاق إلى إيقاف التصدير الجاري."
						: "Closing now stops the active export.",
			});
			if (leave !== 1) {
				event.preventDefault();
				isAppQuitting = false;
				return;
			}
		}
		if (isForceClosing || !editorHasUnsavedChanges) {
			if (
				(process.platform === "win32" || isBackgroundRunEnabled()) &&
				!isForceClosing &&
				!isAppQuitting
			) {
				event.preventDefault();
				closeEditorWindowToHud(editorWindow);
			} else if (
				process.platform === "win32" &&
				isAppQuitting &&
				!IS_SMOKE_EXPORT &&
				!editorWindow.webContents.isDestroyed()
			) {
				exitingEditorPid = editorWindow.webContents.getOSProcessId();
			}
			return;
		}

		event.preventDefault();

		const choice = dialog.showMessageBoxSync(editorWindow, {
			type: "warning",
			buttons:
				uiLanguage === "ar"
					? ["حفظ وإغلاق", "تجاهل وإغلاق", "إلغاء"]
					: ["Save & Close", "Discard & Close", "Cancel"],
			defaultId: 0,
			cancelId: 2,
			title: uiLanguage === "ar" ? "تغييرات غير محفوظة" : "Unsaved Changes",
			message: uiLanguage === "ar" ? "لديك تغييرات غير محفوظة." : "You have unsaved changes.",
			detail:
				uiLanguage === "ar"
					? "هل تريد حفظ المشروع قبل الإغلاق؟"
					: "Do you want to save your project before closing?",
		});

		if (choice === 0) {
			savePending = true;
			ipcMain.on("save-before-close-done", onSaveDone);
			editorWindow.webContents.send("request-save-before-close");
		} else if (choice === 1) {
			finishClose();
		} else {
			isAppQuitting = false;
		}
	});

	return editorWindow;
}

function createSourceSelectorWindowWrapper() {
	sourceSelectorWindow = createSourceSelectorWindow();
	sourceSelectorWindow.on("closed", () => {
		sourceSelectorWindow = null;
	});
	return sourceSelectorWindow;
}

// On macOS, applications and their menu bar stay active until the user quits
// explicitly with Cmd + Q.
app.on("before-quit", (event) => {
	if (!IS_SMOKE_EXPORT && (isRecordingActive || isRecordingFinalizing)) {
		event.preventDefault();
		if (!quitAfterStoppingRecording) {
			quitAfterStoppingRecording = true;
			stopFromTray();
		}
		return;
	}
	if (process.platform === "win32" && !IS_SMOKE_EXPORT && !event.defaultPrevented) {
		const editor = getExistingEditorWindow();
		if (
			editor &&
			deferFullscreenQuit(
				editor,
				() => {
					const activity = editorExports.get(editor);
					return (
						editor === mainWindow &&
						!editorHasUnsavedChanges &&
						!isForceClosing &&
						!activity?.pending &&
						!activity?.running &&
						!isRecordingActive &&
						!isRecordingFinalizing
					);
				},
				() => app.quit(),
			)
		) {
			event.preventDefault();
			return;
		}
	}
	isAppQuitting = true;
});

// Only release shortcuts and hardware after the editor accepted the close.
app.once("will-quit", () => {
	setCaptureAwake(false);
	unregisterScreenshotGlobalShortcut();
	void clearRecordingTrashUndo().catch((error) =>
		console.warn("Could not clear recording undo cache", error),
	);
	killWindowsCaptureProcess();
	void showCursor();
});

let exportShutdownStarted = false;
let exportShutdownComplete = false;
app.on("will-quit", (event) => {
	if (exportShutdownComplete) return;
	event.preventDefault();
	if (exportShutdownStarted) return;
	exportShutdownStarted = true;
	cleanupNativeVideoExportSessions();
	const finish = () => {
		if (exportShutdownComplete) return;
		exportShutdownComplete = true;
		// With no streams the cleanup promise settles in the will-quit
		// microtask checkpoint. Electron still considers itself quitting at
		// that point and ignores a nested quit, leaving a headless process.
		const drain = () => {
			// Keep the GPU channel alive while the actual editor renderer exits.
			// Ignore spare Chromium renderers and bound the wait on a hung driver.
			try {
				if (
					exitingEditorPid &&
					performance.now() < editorSurfaceReleaseUntil + 900 &&
					app.getAppMetrics().some((p) => p.pid === exitingEditorPid)
				) {
					setTimeout(drain, 50);
					return;
				}
			} catch {
				/* Metrics may be unavailable during shutdown. */
			}
			app.quit();
		};
		const remaining = editorSurfaceReleaseUntil - performance.now();
		if (remaining > 0) setTimeout(drain, remaining);
		else setImmediate(drain);
	};
	// A native mux or slow temp volume can outlive normal cleanup. Its journal
	// lets the next launch retry without making this quit wait indefinitely.
	const deadline = setTimeout(finish, 2_000);
	void cleanupAllExportStreams()
		.catch((error) => console.warn("[export] Could not finish export cleanup", error))
		.finally(() => {
			clearTimeout(deadline);
			finish();
		});
});

app.on("window-all-closed", () => {
	// An in-flight recording must survive its window: quitting here would run
	// `before-quit`, kill the capture helper and lose the take. The window is
	// brought back instead, so the user still has a way to stop it.
	if (isRecordingActive && !IS_SMOKE_EXPORT) {
		console.warn("[recording] Ignoring window-all-closed while a recording is active.");
		revealAfterStartMinimized();
		if (!showHudOverlayFromTray()) {
			focusOrCreateMainWindow();
		}
		return;
	}

	// The user asked the app to keep running in the notification area: closing the
	// windows leaves it in standby instead of ending the process. The tray entry is
	// created here because it is now the only way back into the app.
	if (!isAppQuitting && isBackgroundRunEnabled() && !IS_SMOKE_EXPORT && ensureTray()) {
		return;
	}

	if (IS_SMOKE_EXPORT) {
		// A closed BrowserWindow can still have a renderer releasing GPU resources.
		// Keep the GPU process alive until the export renderer exits, with a bound
		// for Chromium builds that retain a spare renderer.
		const deadline = performance.now() + 1500;
		const finish = () => {
			if (isAppQuitting) return;
			if (performance.now() < deadline && app.getAppMetrics().some((p) => p.type === "Tab")) {
				setTimeout(finish, 50);
				return;
			}
			app.quit();
		};
		setImmediate(finish);
	} else if (process.platform !== "darwin") {
		app.quit();
	}
});

app.on("activate", () => {
	// On OS X it's common to re-create a window in the app when the
	// dock icon is clicked and there are no other windows open.
	focusOrCreateMainWindow();
});

app.on("second-instance", () => {
	revealAfterStartMinimized();
	focusOrCreateMainWindow();
});

// Register all IPC handlers when app is ready
app.whenReady().then(async () => {
	if (process.platform === "win32") {
		configureDecodeMonitor((update) => watchDecodePressure(app, update));
	}
	if (hasSingleInstanceLock) {
		void recoverAbandonedExportTemps().catch((error) =>
			console.warn("[export] Could not recover temporary exports", error),
		);
	}
	if (process.platform === "win32") {
		app.setAppUserModelId("dev.recordly.app");
	}

	session.defaultSession.setPermissionCheckHandler(
		(webContents, permission, requestingOrigin, details) => {
			return shouldGrantMediaPermission(
				{
					permission,
					isTrustedCaptureWindow: isHudWebContents(webContents),
					isMainFrame: details.isMainFrame,
					currentDocumentUrl: webContents?.getURL() ?? "",
					// Electron 39 may supply the last committed document URL, including its
					// query, in the requestingOrigin argument for media checks.
					requestingUrl: details.requestingUrl ?? requestingOrigin,
					securityOrigins:
						details.securityOrigin === undefined ? [] : [details.securityOrigin],
				},
				getTrustedCaptureDocumentBaseUrls(),
			);
		},
	);

	session.defaultSession.setPermissionRequestHandler(
		(webContents, permission, callback, details) => {
			const securityOrigin = "securityOrigin" in details ? details.securityOrigin : undefined;

			callback(
				shouldGrantMediaPermission(
					{
						permission,
						isTrustedCaptureWindow: isHudWebContents(webContents),
						isMainFrame: details.isMainFrame,
						currentDocumentUrl: webContents.getURL(),
						requestingUrl: details.requestingUrl,
						securityOrigins: securityOrigin === undefined ? [] : [securityOrigin],
					},
					getTrustedCaptureDocumentBaseUrls(),
				),
			);
		},
	);

	// Recordly does not use WebHID, Web Serial, or WebUSB. Do not grant devices by default.
	session.defaultSession.setDevicePermissionHandler(() => false);

	// macOS prompts for microphone access at the point of use. Asking here blocks
	// the first window behind a modal OS permission flow and makes a fresh install
	// look hung. Windows has no equivalent request API, so retain its diagnostic
	// warnings.
	if (process.platform === "win32") {
		const micStatus = systemPreferences.getMediaAccessStatus("microphone");
		if (micStatus !== "granted") {
			console.warn(
				`[permissions] Microphone access is "${micStatus}" — mic recording may not work. Check Windows Settings > Privacy > Microphone.`,
			);
		}
	}

	ipcMain.on("hud-overlay-close", (event) => {
		if (isHudWebContents(event.sender)) getHudOverlayWindow()?.close();
	});
	ipcMain.on("set-recording-finalizing", (event, finalizing: boolean, success = true) => {
		if (!isHudWebContents(event.sender) || typeof finalizing !== "boolean") return;
		isRecordingFinalizing = finalizing;
		if (!finalizing && !success) {
			quitAfterStoppingRecording = false;
			closeHudAfterSave = false;
		}
		finishCaptureTransition();
	});
	if (process.platform === "darwin" && app.dock) {
		await app.dock.show();
	}
	syncDockIcon();
	// A resident app needs its notification-area entry from the start, otherwise
	// closing the first window would leave it running with no way back.
	if (!IS_SMOKE_EXPORT && (shouldUseTray() || isBackgroundRunEnabled())) {
		ensureTray();
	}
	setupApplicationMenu();
	await Promise.all([
		ensureRecordingsDir(),
		!VITE_DEV_SERVER_URL
			? ensurePackagedRendererServer(RENDERER_DIST).catch((error) => {
					console.warn(
						"[renderer-server] Failed to start packaged renderer server:",
						error,
					);
				})
			: Promise.resolve(),
		ensureMediaServer().catch((error) => {
			console.warn("[media-server] Failed to start media server:", error);
		}),
	]);

	registerIpcHandlers(
		createEditorWindowWrapper,
		createSourceSelectorWindowWrapper,
		() => mainWindow,
		() => sourceSelectorWindow,
		(recording: boolean, sourceName: string) => {
			selectedSourceName = sourceName;
			setHudOverlayRecordingActive(recording);
			isRecordingActive = recording;
			syncCaptureAwake();
			// The tray is permanent while the app is set to stay resident, and during a
			// recording it is the only way back to the controls.
			if (
				isBackgroundRunEnabled() ||
				shouldUseTray() ||
				(recording && shouldShowRecordingTray())
			) {
				ensureTray();
			}
			if (recording) {
				reassertHudOverlayMouseState();
				if (process.platform === "win32" && tray) {
					hideMainWindowForRecording();
				}
			}
			if (!recording) finishCaptureTransition();
		},
	);

	// The renderer owns the language choice, so it reports it here and the tray is
	// rebuilt straight away; the menu was English whatever the app language was.
	ipcMain.handle("set-ui-language", (event, language: unknown) => {
		uiLanguage = normalizeUiLanguage(language);
		setProjectDialogLanguage(event.sender, uiLanguage);
		updateTrayMenu(isRecordingActive);
		return { success: true };
	});

	// System-wide region-capture shortcut ("snip"). Registration failures (another
	// app already owns the accelerator) are logged and ignored.
	void (async () => {
		try {
			const preferences = await readScreenshotPreferences();
			registerScreenshotGlobalShortcut(preferences.globalShortcut, () => {
				void captureScreenshotFromGlobalShortcut();
			});
		} catch (error) {
			console.warn("Failed to register the screenshot global shortcut:", error);
		}
	})();

	if (IS_SMOKE_EXPORT || process.env.RECORDLY_DEV_OPEN_RECORDING_INPUT) {
		await logSmokeExportGpuDiagnostics();
		if (IS_SMOKE_EXPORT) {
			const smokeSource =
				process.env.RECORDLY_SMOKE_EXPORT_PROJECT ??
				process.env.RECORDLY_SMOKE_EXPORT_INPUT ??
				"<missing input>";
			console.log(`[smoke-export] Starting editor smoke export for ${smokeSource}`);
		} else {
			console.log(
				`[dev-open-recording] Starting editor for ${process.env.RECORDLY_DEV_OPEN_RECORDING_INPUT}`,
			);
		}
		createEditorWindowWrapper();
		return;
	}

	const startMinimizedRequested = shouldStartMinimizedOnLaunch(
		(await readStartupPreferences()).startMinimized,
	);
	beginStartMinimizedLaunch(canStartMinimizedWithoutStrandingTheUser(startMinimizedRequested));
	createWindow();
	startColdLaunchVisibilityWatchdog();
	setupAutoUpdates(getUpdateDialogWindow, sendUpdateToastToWindows);
	if (IS_DEV && process.env.RECORDLY_DEV_PREVIEW_UPDATE === "1") {
		setTimeout(() => {
			if (process.platform === "darwin") {
				previewUpdateToast(sendUpdateToastToWindows);
				return;
			}

			void previewNativeUpdateDialog(getUpdateDialogWindow);
		}, 750);
	}

	// Register the display media handler so that renderer's getDisplayMedia()
	// calls land on the pre-selected source without showing a system picker.
	//
	// IMPORTANT: The callback must receive a plain { id, name } Video object.
	// Passing the full DesktopCapturerSource (with thumbnail, appIcon, etc.)
	// via an unsafe cast breaks Electron's internal cursor-constraint
	// propagation and causes cursor: 'never' from the renderer to be silently
	// ignored by the native capture pipeline.
	session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
		try {
			const frame = request.frame;
			const isLiveFrame = Boolean(frame && !frame.isDestroyed());
			const requestingWebContents =
				isLiveFrame && frame ? electronWebContents.fromFrame(frame) : undefined;
			const isHudMainFrame = Boolean(
				isLiveFrame &&
					requestingWebContents &&
					isHudWebContents(requestingWebContents) &&
					frame === requestingWebContents.mainFrame,
			);

			if (
				!shouldGrantDisplayCapture(
					{
						isTrustedCaptureWindow: isHudMainFrame,
						isMainFrame: Boolean(isLiveFrame && frame?.parent === null),
						currentDocumentUrl: isLiveFrame ? (frame?.url ?? "") : "",
						securityOrigin: request.securityOrigin,
						videoRequested: request.videoRequested,
					},
					getTrustedCaptureDocumentBaseUrls(),
				)
			) {
				callback({});
				return;
			}

			// Browser and Linux portal capture starts as soon as this callback
			// resolves, before recording-state-changed is emitted.
			beginHudCaptureProtection();

			const sourceId = getSelectedSourceId();
			// On Linux/Wayland, calling desktopCapturer.getSources() itself
			// invokes the xdg-desktop-portal picker. If we then return one of
			// those sources, Chromium triggers a SECOND portal because the
			// pre-enumerated source IDs are stale on Wayland. To collapse this
			// into a single portal invocation, when the Linux portal sentinel
			// is set we skip getSources entirely and hand back a synthetic
			// source id; Chromium then opens the portal once to actually
			// resolve the capture.
			// Default to the sentinel on Linux when no source has been
			// pre-selected (e.g. fresh session where the renderer skipped the
			// source picker entirely). This avoids calling getSources() which
			// would itself trigger an extra portal dialog.
			const isLinuxPortalSentinel =
				process.platform === "linux" && (sourceId === "screen:linux-portal" || !sourceId);
			if (isLinuxPortalSentinel) {
				callback({ video: { id: "screen:0:0", name: "Entire screen" } });
				return;
			}
			const sources = await desktopCapturer.getSources({ types: ["screen", "window"] });
			const source = resolveCaptureSource(sources, sourceId, getSelectedSourceId());
			if (source) {
				callback({
					video: { id: source.id, name: source.name },
				});
			} else {
				callback({});
			}
		} catch (error) {
			console.error("setDisplayMediaRequestHandler error:", error);
			callback({});
		}
	});

	const currentToastPayload = getCurrentUpdateToastPayload();
	if (currentToastPayload) {
		sendUpdateToastToWindows("update-toast-state", currentToastPayload);
	}
});
