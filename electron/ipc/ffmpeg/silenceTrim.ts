import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveApprovedLocalMediaPath } from "../project/manager";
import { getFfmpegBinaryPath } from "./binary";

// Keep 80 ms of room tone at either cut to avoid clipping quiet consonants.
export function silentEdges(log: string, durationMs: number) {
	let from = 0,
		to = 0,
		start: number | undefined;
	for (const [, kind, raw] of log.matchAll(
		/\[silencedetect[^\]]*\]\s+silence_(start|end):\s+([\d.e+-]+)/g,
	)) {
		const ms = Math.round(Number(raw) * 1000);
		if (!Number.isFinite(ms)) continue;
		if (kind === "start") {
			start = ms;
			continue;
		}
		if (start === undefined || ms <= start) continue;
		if (start <= 1) from = Math.max(0, ms - 80);
		if (Math.abs(ms - durationMs) <= 25) to = Math.max(0, durationMs - start - 80);
		start = undefined;
	}
	if (durationMs - from - to < 250) return { from: 0, to: 0 };
	return { from, to };
}

export async function detectSilentEdges(input: string, offsetMs: number, durationMs: number) {
	if (
		typeof input !== "string" ||
		!Number.isFinite(offsetMs) ||
		offsetMs < 0 ||
		!Number.isFinite(durationMs) ||
		durationMs < 250 ||
		offsetMs + durationMs > 86400000
	)
		throw new Error("Invalid audio range");
	const source = await resolveApprovedLocalMediaPath(input);
	if (!source) throw new Error("Audio source is unavailable");
	const { stderr } = await promisify(execFile)(
		getFfmpegBinaryPath(),
		[
			"-nostdin",
			"-hide_banner",
			"-nostats",
			"-v",
			"info",
			"-threads",
			"1",
			"-protocol_whitelist",
			"file,pipe",
			"-ss",
			String(offsetMs / 1000),
			"-i",
			source,
			"-map",
			"0:a:0",
			"-vn",
			"-filter_threads",
			"1",
			"-af",
			`asetpts=PTS-STARTPTS,atrim=duration=${durationMs / 1000},silencedetect=noise=-45dB:d=0.3`,
			"-f",
			"null",
			"-",
		],
		{ windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 ** 2 },
	);
	return silentEdges(stderr, durationMs);
}
