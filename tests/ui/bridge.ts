import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
export async function installDesktopBridge(
	page: Page,
	videoFixture = "preview.mp4",
	platform: "darwin" | "win32" | "linux" = "darwin",
) {
	// Production preview serves only dist. Give its media fixtures the same URLs as Vite dev.
	await page.route("**/tests/ui/fixtures/recording-thumbnail.jpg", async (route) => {
		await route.fulfill({
			contentType: "image/jpeg",
			body: await readFile(new URL("./fixtures/recording-thumbnail.jpg", import.meta.url)),
		});
	});
	await page.route("**/tests/ui/fixtures/*.mp4", async (route) => {
		const name = new URL(route.request().url()).pathname.split("/").pop();
		if (name !== "preview.mp4" && name !== "filmstrip.mp4") return route.fallback();
		const media = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
		const headers = { "accept-ranges": "bytes", "content-type": "video/mp4" };
		const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? "");
		if (!range) return route.fulfill({ headers, body: media });
		const start = Number(range[1]);
		const end = Math.min(range[2] ? Number(range[2]) : media.length - 1, media.length - 1);
		if (start > end) {
			return route.fulfill({
				status: 416,
				headers: { ...headers, "content-range": `bytes */${media.length}` },
			});
		}
		await route.fulfill({
			status: 206,
			headers: { ...headers, "content-range": `bytes ${start}-${end}/${media.length}` },
			body: media.subarray(start, end + 1),
		});
	});
	await page.addInitScript(
		({ videoFixture, platform }) => {
			const success = async () => ({ success: true });
			const subscribe = () => () => undefined;
			const source = {
				id: "screen:1:0",
				name: "Built-in Display",
				thumbnail: "",
				display_id: "1",
			};
			Object.assign(window, {
				electronAPI: {
					getAppSetting: () => null,
					finishRecordingStartup: async () => undefined,
					showProjectDashboard: async () => {
						document.documentElement.dataset.dashboardOpened = "true";
					},
					chooseRecordingsDirectory: async () => ({
						success: true,
						path: "/new-recordings",
						canceled: false,
					}),
					setHudOverlayCaptureProtection: async (enabled: boolean) => {
						document.documentElement.dataset.hideHud = String(enabled);
						return { success: true, enabled };
					},
					previewUpdateToast: async () => ({ success: true }),
					setRecordingsRemoved: async () => ({ success: true, value: null }),
					getRecordingThumbnail: async () => ({ success: false, error: "Unavailable" }),
					setAppSetting: () => true,
					getExperimentalUpdatesEnabled: async () => false,
					getScreenRecordingPermissionStatus: async () => ({
						success: true,
						status: "granted",
					}),
					getAccessibilityPermissionStatus: async () => ({
						success: true,
						trusted: true,
					}),
					getPlatform: async () => platform,
					getWindowChrome: async () => ({ trafficLightsVisible: true }),
					onWindowChromeChanged: (
						callback: (chrome: { trafficLightsVisible: boolean }) => void,
					) => {
						const listener = (event: Event) => callback((event as CustomEvent).detail);
						window.addEventListener("test-window-chrome", listener);
						return () => window.removeEventListener("test-window-chrome", listener);
					},
					getAppVersion: async () => "1.4.0",
					getProjectPreview: async () => ({
						success: false,
						error: "Preview unavailable",
					}),
					getAnnouncements: async () => ({ success: true, announcements: [] }),
					loadCurrentProjectFile: async () => ({ success: false }),
					createProjectFile: async () => {
						document.documentElement.dataset.projectCreates = String(
							Number(document.documentElement.dataset.projectCreates || 0) + 1,
						);
						return {
							success: true,
							path: "/projects/Untitled Project.recordly",
							projectId: "test-project",
						};
					},
					saveProjectFile: async (
						_data: unknown,
						_name: string,
						projectPath: string,
						thumbnail?: string,
					) => {
						document.documentElement.dataset.projectSaves = String(
							Number(document.documentElement.dataset.projectSaves || 0) + 1,
						);
						if (thumbnail)
							document.documentElement.dataset.savedThumbnail = thumbnail.slice(
								0,
								22,
							);
						return { success: true, path: projectPath, projectId: "test-project" };
					},
					showRecordingHud: async () => {
						document.documentElement.dataset.hudOpened = "true";
					},
					trashProjectFiles: async (paths: string[]) => ({
						success: true,
						deleted: paths,
						errors: [],
					}),
					getCurrentRecordingSession: async () => ({ success: true, session: null }),
					getCurrentVideoPath: async () => ({
						success: true,
						path: `${location.origin}/tests/ui/fixtures/${videoFixture}`,
					}),
					getCursorTelemetry: async () => ({ success: true, samples: [] }),
					getVideoAudioFallbackPaths: async () => ({ success: true, paths: [] }),
					getWhisperSmallModelStatus: async () => ({ success: true, exists: false }),
					listProjectFiles: async () => ({ success: true, projects: [], entries: [] }),
					setCurrentVideoPath: success,
					finishRecordingImport: success,
					setCurrentRecordingSession: success,
					setHasUnsavedChanges: success,
					onMenuSaveProject: subscribe,
					onMenuSaveProjectAs: subscribe,
					onMenuLoadProject: subscribe,
					onMenuAbout: subscribe,
					onRequestSaveBeforeClose: subscribe,
					onRecordingSessionChanged: subscribe,
					onWhisperSmallModelDownloadProgress: subscribe,
					getSelectedSource: async () => source,
					getSources: async () => [source],
					selectSource: success,
					onSelectedSourceChanged: subscribe,
					getRecordingsDirectory: async () => ({ success: true, path: "/recordings" }),
					// The dashboard settings section calls these on mount; without a stub
					// it throws "getStartupPreferences is not a function" and React drops
					// the whole section, which looked like a product regression.
					getStartupPreferences: async () => ({
						success: true,
						supported: false,
						openAtLogin: false,
						startMinimized: false,
					}),
					setStartupPreferences: async (patch: {
						openAtLogin?: boolean;
						startMinimized?: boolean;
					}) => ({
						success: true,
						supported: false,
						openAtLogin: Boolean(patch?.openAtLogin),
						startMinimized: Boolean(patch?.startMinimized),
					}),
					getProjectsDirectory: async () => ({ success: true, path: "/projects" }),
					revealInFolder: async () => ({ success: true }),
					getHudOverlayMousePassthroughSupported: async () => ({
						success: true,
						supported: true,
					}),
					getHudOverlayCaptureProtection: async () => ({
						success: true,
						enabled: false,
						supported: true,
					}),
					getRecordingAudioLabConfig: async () => ({ success: true, enabled: false }),
					getCountdownDelay: async () => ({ success: true, delay: 3 }),
					setCountdownDelay: success,
					getRecordingPreferences: async () => ({
						success: true,
						microphoneEnabled: false,
						systemAudioEnabled: true,
					}),
					setRecordingPreferences: success,
					onStopRecordingFromTray: subscribe,
					onRecordingStateChanged: subscribe,
					onRecordingInterrupted: subscribe,
					hudOverlayRendererReady: success,
					hudOverlaySetIgnoreMouse: success,
					getEditorMode: async () => false,
					onEditorModeChanged: subscribe,
					getActiveCountdown: async () => ({ success: true, seconds: 3 }),
					onCountdownTick: subscribe,
					cancelCountdown: async () => {
						document.documentElement.dataset.countdownCancelled = "true";
						return { success: true };
					},
					getCurrentUpdateToastPayload: async () => ({
						version: "1.4.1",
						detail: "A new version of Recordly is available.",
						phase: "available",
						delayMs: 60000,
						isPreview: true,
					}),
					onUpdateToastStateChanged: subscribe,
					dismissUpdateToast: async () => {
						document.documentElement.dataset.updateDismissed = "true";
						return { success: true };
					},
					...window.electronAPI,
				},
			});
		},
		{ videoFixture, platform },
	);
}

/** Overrides can run before or after bridge defaults; Playwright does not order init scripts. */
export async function installDesktopBridgeOverrides<T = undefined>(
	page: Page,
	setup: (arg: T) => void,
	arg?: T,
) {
	await page.addInitScript({
		content: `window.electronAPI ??= {}; (${setup.toString()})(${JSON.stringify(arg) ?? "undefined"});`,
	});
}
