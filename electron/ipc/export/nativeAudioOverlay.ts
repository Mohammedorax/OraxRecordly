import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getAudioFadeDurations } from "../../../src/components/video-editor/audio/audioFade";
import {
	isValidNativeAudioOverlay,
	type NativeAudioOverlay,
} from "../../../src/lib/exporter/nativeAudioOverlay";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";

const execFileAsync = promisify(execFile);
const localInputOptions = [
	"-protocol_whitelist",
	"file",
	"-format_whitelist",
	"mov,wav,mp3,aac,flac,ogg",
];
export async function resolveNativeAudioOverlay(
	overlay: NativeAudioOverlay,
	duration: number,
	resolvePath: (path: string, label: string) => Promise<string>,
) {
	if (!isValidNativeAudioOverlay(overlay, duration)) throw new Error("Invalid audio overlay");
	return { ...overlay, path: await resolvePath(overlay.path, "Native audio overlay") };
}

type Channels = 1 | 2;
export async function probeOverlayChannels(
	binary: string,
	path: string,
): Promise<Channels | 0 | null> {
	const { stdout } = await execFileAsync(
		binary,
		[
			"-v",
			"error",
			...localInputOptions,
			"-select_streams",
			"a",
			"-show_entries",
			"stream=channels,start_time",
			"-of",
			"json",
			path,
		],
		{ ...HIDDEN_WINDOW_OPTIONS, timeout: 10_000, maxBuffer: 64 * 1024 },
	);
	const streams = JSON.parse(stdout).streams;
	if (!Array.isArray(streams)) return null;
	if (!streams.length) return 0;
	if (streams.length !== 1 || Number(streams[0].start_time ?? 0) !== 0) return null;
	const channels = streams[0].channels;
	return channels === 1 || channels === 2 ? channels : null;
}

export function buildOverlayMixArgs(
	video: string,
	output: string,
	overlay: NativeAudioOverlay,
	durationSec: number,
	sourceChannels: 0 | Channels,
	overlayChannels: Channels,
) {
	if (!isValidNativeAudioOverlay(overlay, durationSec)) throw new Error("Invalid audio overlay");
	const channels = sourceChannels || 2;
	const layout = channels === 1 ? "mono" : "stereo";
	const pan =
		channels === overlayChannels
			? ""
			: channels === 1
				? ",pan=mono|c0=0.5*c0+0.5*c1"
				: ",pan=stereo|c0=c0|c1=c0";
	const start = overlay.sourceStartMs * 48;
	const length = (overlay.endMs - overlay.startMs) * 48;
	const total = Math.round(durationSec * 48000);
	const lengthMs = overlay.endMs - overlay.startMs;
	const { fadeIn, fadeOut } = getAudioFadeDurations(overlay, lengthMs);
	const fade = [
		fadeIn > 0 ? `afade=t=in:st=0:d=${fadeIn / 1000}:curve=tri` : "",
		fadeOut > 0
			? `afade=t=out:st=${(lengthMs - fadeOut) / 1000}:d=${fadeOut / 1000}:curve=tri`
			: "",
	]
		.filter(Boolean)
		.map((value) => "," + value)
		.join("");
	const filters = [
		`[1:a:0]aresample=48000,aformat=sample_fmts=fltp,atrim=start_sample=${start}:end_sample=${start + length},asetpts=N/SR/TB${pan},volume=${overlay.volume}${fade}[clip]`,
	];
	let clip = "[clip]";
	if (overlay.startMs > 0) {
		filters.push(
			`anullsrc=r=48000:cl=${layout},atrim=end_sample=${overlay.startMs * 48},aformat=sample_fmts=fltp[silence]`,
			"[silence][clip]concat=n=2:v=0:a=1[delayed]",
		);
		clip = "[delayed]";
	}
	if (sourceChannels) {
		filters.push(
			"[0:a:0]aresample=48000,aformat=sample_fmts=fltp,asetpts=N/SR/TB[base]",
			`[base]${clip}amix=inputs=2:normalize=0:duration=longest[mix]`,
		);
		clip = "[mix]";
	}
	// Mirror the offline mixer's symmetric knee at 0.9 and ceiling at 0.985.
	const limited =
		"if(lte(abs(val(ch)),0.9),val(ch),sgn(val(ch))*min(0.985,0.9+0.1*tanh((abs(val(ch))-0.9)/0.1)))";
	filters.push(
		`${clip}apad,atrim=end_sample=${total},aeval='${limited}':c=same,aformat=sample_fmts=s16[audio]`,
	);
	return [
		"-y",
		"-hide_banner",
		"-v",
		"error",
		"-stats_period",
		"0.5",
		"-progress",
		"pipe:2",
		"-nostats",
		"-filter_complex_threads",
		"2",
		...localInputOptions,
		"-i",
		video,
		...localInputOptions,
		"-i",
		overlay.path,
		"-filter_complex",
		filters.join(";"),
		"-map",
		"0:v:0",
		"-map",
		"[audio]",
		"-map_metadata",
		"-1",
		"-map_chapters",
		"-1",
		"-c:v",
		"copy",
		"-c:a",
		"aac",
		"-b:a",
		"192k",
		"-movflags",
		"+faststart",
		output,
	];
}
