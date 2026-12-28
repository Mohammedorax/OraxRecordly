import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { bindPreviewAwake, setEditorActivity } from "./previewAwake";

const guard = vi.hoisted(() => ({
	start: vi.fn(() => 35),
	isStarted: vi.fn(() => true),
	stop: vi.fn(),
}));
vi.mock("electron", () => ({ powerSaveBlocker: guard }));

it("holds a single display request only during visible main-frame playback", () => {
	const contents = Object.assign(new EventEmitter(), {
		ipc: new EventEmitter(),
		mainFrame: {},
		isDestroyed: () => false,
		setBackgroundThrottling: vi.fn(),
	});
	const win = Object.assign(new EventEmitter(), {
		webContents: contents,
		isVisible: () => true,
		isMinimized: () => false,
		isDestroyed: () => false,
	});
	bindPreviewAwake(win as unknown as BrowserWindow);
	const play = (value: unknown, senderFrame = contents.mainFrame) =>
		contents.ipc.emit("editor-preview-playing", { senderFrame }, value);
	play(true, {});
	play("true");
	expect(guard.start).not.toHaveBeenCalled();
	play(true);
	play(true);
	expect(guard.start).toHaveBeenCalledExactlyOnceWith("prevent-display-sleep");
	expect(contents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(false);
	setEditorActivity(win as unknown as BrowserWindow, "export", true);
	win.emit("minimize");
	win.emit("hide");
	expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
	setEditorActivity(win as unknown as BrowserWindow, "export", false);
	expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
	expect(guard.stop).toHaveBeenCalledExactlyOnceWith(35);
	win.emit("restore");
	setEditorActivity(win as unknown as BrowserWindow, "export", true);
	setEditorActivity(win as unknown as BrowserWindow, "export", false);
	expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
	play(false);
	win.emit("show");
	expect(guard.start).toHaveBeenCalledTimes(2);
	play(true);
	contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	win.emit("show");
	expect(guard.start).toHaveBeenCalledTimes(3);
	play(true);
	contents.emit("render-process-gone");
	contents.emit("destroyed");
	win.emit("closed");
	expect(guard.stop).toHaveBeenCalledTimes(4);
});
