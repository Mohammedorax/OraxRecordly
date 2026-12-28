import { type BrowserWindow, powerSaveBlocker } from "electron";
import { reportPreviewHealth, setLargePreview } from "./exportScheduling";

// A pause must not throttle a running export, nor may export completion
// throttle a visible preview. Each reason belongs to its own editor.
const previewing = new WeakSet<BrowserWindow>();
const exporting = new WeakSet<BrowserWindow>();
const pendingQuit = new WeakSet<BrowserWindow>();

// Let Windows detach the fullscreen surface while the GPU channel is
// still alive. Never unmount the editor here: a quit may be cancelled.
export function deferFullscreenQuit(win: BrowserWindow, isSafe: () => boolean, quit: () => void) {
	if (pendingQuit.has(win)) return true;
	if (win.isDestroyed() || !win.isVisible() || !win.isFullScreen() || !isSafe()) return false;
	pendingQuit.add(win);
	win.hide();
	setTimeout(() => {
		pendingQuit.delete(win);
		if (win.isDestroyed() || win.isVisible()) return;
		if (!isSafe()) {
			win.show();
			return;
		}
		// Re-enter the normal quit path. Its save and export guards still run.
		quit();
	}, 350);
	return true;
}

export function setEditorActivity(
	win: BrowserWindow,
	reason: "preview" | "export",
	active: boolean,
) {
	const owners = reason === "preview" ? previewing : exporting;
	if (owners.has(win) === active) return;
	if (active) owners.add(win);
	else owners.delete(win);
	if (win.isDestroyed() || win.webContents.isDestroyed()) return;
	win.webContents.setBackgroundThrottling(!previewing.has(win) && !exporting.has(win));
}

/** Only the editor's own main frame may hold a display request. A paused,
 * hidden, minimized or crashed preview must not keep the display awake. */
export function bindPreviewAwake(win: BrowserWindow) {
	const contents = win.webContents;
	const owner = Symbol("editor");
	let playing = false;
	let token: number | undefined;
	const release = () => {
		setLargePreview(owner, false);
		setEditorActivity(win, "preview", false);
		if (token === undefined) return;
		try {
			if (powerSaveBlocker.isStarted(token)) powerSaveBlocker.stop(token);
		} catch (error) {
			console.warn("[preview] Unable to release display request", error);
		}
		token = undefined;
	};
	const reset = () => {
		playing = false;
		release();
	};
	const refresh = () => {
		if (!playing || win.isDestroyed() || !win.isVisible() || win.isMinimized()) {
			release();
			return;
		}
		setLargePreview(owner, true, (busy) => {
			if (!contents.isDestroyed() && !contents.isCrashed()) {
				contents.send("editor-decode-pressure", busy);
			}
		});
		setEditorActivity(win, "preview", true);
		if (token !== undefined) return;
		try {
			token = powerSaveBlocker.start("prevent-display-sleep");
		} catch (error) {
			console.warn("[preview] Unable to keep the display awake", error);
		}
	};
	contents.ipc.on("editor-preview-playing", (event, active) => {
		if (event.senderFrame !== contents.mainFrame || typeof active !== "boolean") return;
		playing = active;
		refresh();
	});
	contents.ipc.on("editor-preview-health", (event, healthy) => {
		if (event.senderFrame !== contents.mainFrame || typeof healthy !== "boolean") return;
		reportPreviewHealth(owner, healthy);
	});
	contents.on("did-start-navigation", (event) => {
		if (event.isMainFrame && !event.isSameDocument) reset();
	});
	contents.on("render-process-gone", reset);
	contents.once("destroyed", reset);
	win.on("hide", release);
	win.on("minimize", release);
	win.on("show", refresh);
	win.on("restore", refresh);
	win.once("closed", reset);
}
