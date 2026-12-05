import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	ensureSampleVideo,
	repoRoot,
	resolveElectronBinary,
	waitForJson,
} from "./helpers";

/**
 * One automated export through the shipped application.
 *
 * Shared by the smoke and fallback specs so both drive the app the same way: a
 * generated clip goes in, the app runs its own `RECORDLY_SMOKE_EXPORT` flow, and
 * the report it writes is the result. The app is spawned directly because
 * Playwright's `_electron.launch()` cannot attach any more (Chromium 132+
 * rejects `--remote-debugging-port` on the command line).
 */
export type SmokeExportReport = {
	success?: boolean;
	phase?: string;
	error?: string;
	outputPath?: string;
	elapsedMs?: number;
	format?: string;
	pipelineModel?: string;
	backendPreference?: string;
	/** True when a successful export left the open editor preview mounted. */
	previewKept?: boolean;
	metrics?: {
		frameCount?: number;
		renderBackend?: string;
		encodeBackend?: string;
		encoderName?: string;
		effectiveDurationSec?: number;
		/** Mean luma of the rendered frames; 0 means the export was black. */
		sampledLuma?: number;
	};
};

export type SmokeExportRun = {
	report: SmokeExportReport;
	outputPath: string;
	inputPath: string;
	workDirectory: string;
	readMainLog: () => Promise<string>;
	cleanup: () => Promise<void>;
};

export type SmokeExportOptions = {
	/** Extra environment for the app, on top of the smoke-export contract. */
	env?: Record<string, string>;
	/** Extra Electron command-line arguments (for example `--disable-gpu`). */
	electronArgs?: string[];
	/** How long to wait for the report before failing. */
	reportTimeoutMs?: number;
};

export async function runSmokeExport(options: SmokeExportOptions = {}): Promise<SmokeExportRun> {
	// Canonicalize: `os.tmpdir()` returns the 8.3 short form on some Windows hosts
	// (`C:\Users\RUNNER~1\...`), and the app judges readability by the real path.
	const workDirectory = await fs.realpath(
		await fs.mkdtemp(path.join(os.tmpdir(), "recordly-e2e-")),
	);
	const inputPath = await ensureSampleVideo(workDirectory);
	const outputPath = path.join(workDirectory, "e2e-export.mp4");
	const reportPath = `${outputPath}.report.json`;

	// Everything the app persists (projects, settings, localStorage, recent lists)
	// must land inside this run's temporary directory. Neither `APPDATA` nor
	// Chromium's `--user-data-dir` changes the app's profile (it pins userData to
	// `%APPDATA%\Recordly` from the OS known-folder API), so the app honors
	// `RECORDLY_USER_DATA_DIR` for unpackaged builds and the suite points it here.
	// Without this the suite writes into the developer's real profile: earlier runs
	// left ~25 unusable projects and stale history entries behind.
	const userDataDirectory = path.join(workDirectory, "userdata");
	const recordingsDirectory = path.join(workDirectory, "recordings");
	await fs.mkdir(userDataDirectory, { recursive: true });
	await fs.mkdir(recordingsDirectory, { recursive: true });

	// Electron's stdout is a pipe here and can stay empty even when the app
	// fails, so the log goes to a real file and is read back on failure.
	const mainLogPath = path.join(workDirectory, "main-process.log");
	const mainLogFd = openSync(mainLogPath, "a");

	// Playwright's runner marks Electron as a Node process; inheriting that makes
	// the spawned app boot as Node and never open a window.
	const childEnv: NodeJS.ProcessEnv = { ...process.env };
	delete childEnv.ELECTRON_RUN_AS_NODE;

	const appProcess: ChildProcess = spawn(
		resolveElectronBinary(),
		[repoRoot, ...(options.electronArgs ?? [])],
		{
			cwd: repoRoot,
			env: {
				...childEnv,
				ELECTRON_ENABLE_LOGGING: "1",
				RECORDLY_SMOKE_EXPORT: "1",
				RECORDLY_SMOKE_EXPORT_INPUT: inputPath,
				RECORDLY_SMOKE_EXPORT_OUTPUT: outputPath,
				RECORDLY_SMOKE_EXPORT_QUALITY: "medium",
				RECORDLY_SMOKE_EXPORT_FPS: "24",
				// Redirect the whole profile into the throwaway directory.
				RECORDLY_USER_DATA_DIR: userDataDirectory,
				RECORDLY_TEST_RECORDINGS_DIR: recordingsDirectory,
				...(options.env ?? {}),
			},
			stdio: ["ignore", mainLogFd, mainLogFd],
		},
	);

	const readMainLog = async () => {
		const text = await fs.readFile(mainLogPath, "utf8").catch(() => "");
		return text.split(/\r?\n/).slice(-60).join("\n");
	};

	let cleanedUp = false;
	const cleanup = async () => {
		if (cleanedUp) return;
		cleanedUp = true;
		appProcess.kill();
		await new Promise((resolve) => setTimeout(resolve, 500));
		if (!appProcess.killed) {
			appProcess.kill("SIGKILL");
		}
		closeSync(mainLogFd);
		await fs.rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
	};

	try {
		let report: SmokeExportReport;
		try {
			report = await waitForJson<SmokeExportReport>(
				reportPath,
				options.reportTimeoutMs ?? 240_000,
			);
		} catch (error) {
			throw new Error(
				`${String(error)}\n--- main process output ---\n${await readMainLog()}`,
			);
		}

		// The isolated profile must have been used. If this fails, the app wrote into
		// the developer's real %APPDATA%\Recordly and the suite is polluting it.
		const profileEntries = await fs.readdir(userDataDirectory).catch(() => [] as string[]);
		if (profileEntries.length === 0) {
			throw new Error(
				`The app did not use the isolated profile at ${userDataDirectory}; it may have written into the real user data directory instead.`,
			);
		}

		return { report, outputPath, inputPath, workDirectory, readMainLog, cleanup };
	} catch (error) {
		await cleanup();
		throw error;
	}
}
