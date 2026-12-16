import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { app, ipcMain } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getActiveExportActivityCount } from "../../exportPowerGuard";
import { discardOwnedExportPath, registerOwnedExportPath } from "../export/exportStream";
import {
	exportNativeStaticLayoutVideo,
	nativeStaticLayoutExportSessions,
	nativeVideoExportSessions,
} from "../export/native-video";
import * as validator from "../export/validateExport";

vi.mock("node:child_process", async (original) => ({
	...(await original<typeof import("node:child_process")>()),
	spawn: vi.fn(),
}));

vi.mock("electron", () => ({
	app: {
		getAppPath: () => process.cwd(),
		getPath: () => process.env.TEMP ?? process.cwd(),
		isPackaged: false,
	},
	BrowserWindow: {
		fromWebContents: () => null,
	},
	dialog: {
		showSaveDialog: vi.fn(),
	},
	ipcMain: {
		handle: vi.fn(),
		on: vi.fn(),
	},
	powerSaveBlocker: {
		isStarted: () => true,
		start: () => 1,
		stop: vi.fn(),
	},
}));

vi.mock("../ffmpeg/binary", () => ({
	getFfmpegBinaryPath: () => "ffmpeg",
	getFfprobeBinaryPath: () => "ffprobe",
}));

import { moveExportedTempFile, registerExportHandlers } from "./export";

const tempDirs: string[] = [];

async function makeTempDir() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-export-move-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.allSettled(
		tempDirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

it("releases the power guard when a static export cannot create its scratch directory", async () => {
	vi.spyOn(fs, "mkdir").mockRejectedValueOnce(new Error("Drive full"));
	await expect(
		exportNativeStaticLayoutVideo("ffmpeg", {
			inputPath: "source.mp4",
			width: 320,
			height: 180,
			contentWidth: 320,
			contentHeight: 180,
			offsetX: 0,
			offsetY: 0,
			frameRate: 30,
			durationSec: 2,
			bitrate: 1000000,
			encodingMode: "balanced",
			backgroundColor: "#ffffff",
		}),
	).rejects.toThrow("Drive full");
	expect(nativeStaticLayoutExportSessions.size).toBe(0);
	expect(getActiveExportActivityCount()).toBe(0);
});

it("releases only the abandoned renderer's native exports on crash and close", async () => {
	registerExportHandlers();
	const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls);
	const start = handlers.get("native-video-export-start")!;
	const cancel = handlers.get("native-video-export-cancel")!;
	const begin = async (id: number) => {
		const sender = Object.assign(new EventEmitter(), {
			id,
			isDestroyed: () => false,
			isCrashed: () => false,
		});
		const child = Object.assign(new EventEmitter(), {
			stdin: new PassThrough(),
			stderr: new PassThrough(),
			kill: vi.fn(() => child.emit("close", null, "SIGKILL")),
		});
		vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
		const event = { sender } as unknown as Electron.IpcMainInvokeEvent;
		const result = await start(event, {
			width: 320,
			height: 180,
			frameRate: 30,
			inputMode: "h264-stream",
		});
		expect(result.success).toBe(true);
		return { sender, child, event, id: result.sessionId };
	};
	const first = await begin(1);
	const second = await begin(2);
	const layout = { sender: second.event.sender, terminating: false, currentProcess: null };
	nativeStaticLayoutExportSessions.set("layout", layout);
	try {
		expect(getActiveExportActivityCount()).toBe(2);
		first.sender.emit("render-process-gone");
		expect(first.child.kill).toHaveBeenCalledOnce();
		expect(first.child.stdin.destroyed).toBe(true);
		expect(getActiveExportActivityCount()).toBe(1);
		await cancel(first.event, second.id);
		expect(second.child.kill).not.toHaveBeenCalled();
		await handlers.get("native-static-layout-export-cancel")!(first.event, "layout");
		expect(layout.terminating).toBe(false);
		expect(layout).not.toHaveProperty("discardCheckpoints");
		const cancelled = { ...layout };
		nativeStaticLayoutExportSessions.set("cancelled", cancelled);
		await handlers.get("native-static-layout-export-cancel")!(second.event, "cancelled");
		expect(cancelled).toMatchObject({ terminating: true, discardCheckpoints: true });
		second.sender.emit("destroyed");
		expect(second.child.kill).toHaveBeenCalledOnce();
		expect(layout.terminating).toBe(true);
		expect(layout).not.toHaveProperty("discardCheckpoints");
		expect(nativeVideoExportSessions.size).toBe(0);
		expect(getActiveExportActivityCount()).toBe(0);
	} finally {
		nativeStaticLayoutExportSessions.delete("layout");
		nativeStaticLayoutExportSessions.delete("cancelled");
		await cancel(first.event, first.id);
		await cancel(second.event, second.id);
	}
});

it("cancels pending validation for the sender before publication, without poisoning a retry", async () => {
	const dir = await makeTempDir();
	vi.spyOn(app, "getPath").mockReturnValue(dir);
	const tempPath = path.join(dir, "render.mp4");
	const outputPath = path.join(dir, "destination.mp4");
	await fs.writeFile(tempPath, "new");
	await fs.writeFile(outputPath, "old");
	const sender = { id: 17, isDestroyed: () => false, isCrashed: () => false };
	const event = { sender } as unknown as Electron.IpcMainInvokeEvent;
	await registerOwnedExportPath(tempPath, { rendererId: sender.id });
	registerExportHandlers();
	const finalize = new Map(vi.mocked(ipcMain.handle).mock.calls).get("finalize-exported-video")!;
	const cancel = new Map(vi.mocked(ipcMain.on).mock.calls).get("cancel-export-save")!;
	const payload = { tempPath, fileName: "out.mp4", outputPath };
	const validation = vi
		.spyOn(validator, "validateExport")
		.mockImplementationOnce(async (_file, _check, _expected, signal) => {
			cancel({ sender: { id: 18 } } as unknown as Electron.IpcMainEvent);
			expect(signal?.aborted).toBe(false);
			cancel({ sender } as unknown as Electron.IpcMainEvent);
			expect(signal?.aborted).toBe(true);
		});
	try {
		expect((await finalize(event, payload)).success).toBe(false);
		expect(validation).toHaveBeenCalledOnce();
		expect(await fs.readFile(outputPath, "utf8")).toBe("old");
		expect(await fs.readFile(tempPath, "utf8")).toBe("new");
		validation.mockResolvedValueOnce(undefined);
		expect((await finalize(event, payload)).success).toBe(true);
		expect(await fs.readFile(outputPath, "utf8")).toBe("new");
	} finally {
		await discardOwnedExportPath(tempPath);
	}
});

describe("moveExportedTempFile", () => {
	it("moves an app-managed export temp file to the selected destination", async () => {
		const dir = await makeTempDir();
		const tempPath = path.join(dir, "export-temp.mp4");
		const destinationPath = path.join(dir, "export-final.mp4");
		await fs.writeFile(tempPath, "recordly-export");

		await moveExportedTempFile(tempPath, destinationPath);

		await expect(fs.readFile(destinationPath, "utf8")).resolves.toBe("recordly-export");
		await expect(fs.access(tempPath)).rejects.toThrow();
	});

	it("falls back when Windows reports the destination already exists during initial rename", async () => {
		const dir = await makeTempDir();
		const tempPath = path.join(dir, "export-temp.mp4");
		const destinationPath = path.join(dir, "export-final.mp4");
		await fs.writeFile(tempPath, "new-export");
		await fs.writeFile(destinationPath, "previous-export");

		const originalRename = fs.rename.bind(fs);
		const renameSpy = vi.spyOn(fs, "rename");
		renameSpy.mockImplementation(async (from, to) => {
			if (from === tempPath && to === destinationPath) {
				const error = new Error("destination exists") as NodeJS.ErrnoException;
				error.code = "EEXIST";
				throw error;
			}

			return originalRename(from, to);
		});

		await moveExportedTempFile(tempPath, destinationPath);

		await expect(fs.readFile(destinationPath, "utf8")).resolves.toBe("new-export");
		await expect(fs.access(tempPath)).rejects.toThrow();
	});
});
