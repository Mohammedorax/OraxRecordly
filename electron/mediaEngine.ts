import { spawn } from "node:child_process";
import { HIDDEN_WINDOW_OPTIONS } from "./childProcess";

interface MediaHelperEnvironment {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

export function startRecordingHelper(
	executable: string,
	args: string[],
	environment?: MediaHelperEnvironment,
) {
	return spawn(executable, args, {
		...environment,
		...HIDDEN_WINDOW_OPTIONS,
		stdio: ["pipe", "pipe", "pipe"],
	});
}

export function startExportHelper(
	executable: string,
	args: string[],
	environment?: MediaHelperEnvironment,
) {
	return spawn(executable, args, {
		...environment,
		...HIDDEN_WINDOW_OPTIONS,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

export function startQuietExportHelper(executable: string, args: string[]) {
	return spawn(executable, args, {
		...HIDDEN_WINDOW_OPTIONS,
		stdio: ["ignore", "ignore", "pipe"],
	});
}

export function startRawFrameEncoder(executable: string, args: string[]) {
	return spawn(executable, args, {
		...HIDDEN_WINDOW_OPTIONS,
		stdio: ["pipe", "ignore", "pipe"],
	});
}
