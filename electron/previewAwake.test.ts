import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { bindPreviewAwake, deferFullscreenQuit, setEditorActivity } from "./previewAwake";

const guard = vi.hoisted(() => ({
	start: vi.fn(() => 35),
	isStarted: vi.fn(() => true),
	stop: vi.fn(),
}));
vi.mock("electron", () => ({ powerSaveBlocker: guard }));

it("defers only a safe fullscreen quit and restores a newly busy editor", () => {
	vi.useFakeTimers();
	try {
		let visible = true;
		let safe = false;
		let fullscreen = true;
		const quit = vi.fn();
		const win = {
			isFullScreen: () => fullscreen,
			isVisible: () => visible,
			isDestroyed: () => false,
			hide: () => {
				visible = false;
			},
			show: () => {
				visible = true;
			},
		} as unknown as BrowserWindow;
		const attempt = () => deferFullscreenQuit(win, () => safe, quit);
		expect(attempt()).toBe(false);
		expect(visible).toBe(true);
		safe = true;
		expect(attempt()).toBe(true);
		expect(visible).toBe(false);
		safe = false;
		vi.advanceTimersByTime(350);
		expect(visible).toBe(true);
		expect(quit).not.toHaveBeenCalled();
		safe = true;
		fullscreen = false;
		expect(attempt()).toBe(false);
		fullscreen = true;
		expect(attempt()).toBe(true);
		win.show();
		vi.advanceTimersByTime(350);
		expect(quit).not.toHaveBeenCalled();
		expect(attempt()).toBe(true);
		expect(attempt()).toBe(true);
		vi.advanceTimersByTime(350);
		expect(quit).toHaveBeenCalledOnce();
		expect(attempt()).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});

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
