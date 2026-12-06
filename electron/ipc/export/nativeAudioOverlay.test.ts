import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	getNativeAudioOverlay,
	type NativeAudioOverlay,
} from "../../../src/lib/exporter/nativeAudioOverlay";
import {
	buildOverlayMixArgs,
	probeOverlayChannels,
	resolveNativeAudioOverlay,
} from "./nativeAudioOverlay";

const requireBinary = createRequire(import.meta.url);
const binary = requireBinary("ffmpeg-static");
const probe = requireBinary("ffprobe-static").path;
const directory = mkdtempSync(path.join(os.tmpdir(), "recordly-overlay-test-"));
const overlay: NativeAudioOverlay = {
	path: path.join(directory, "clip.wav"),
	startMs: 500,
	endMs: 1000,
	sourceStartMs: 500,
	volume: 0.5,
};
function run(args: string[]) {
	return execFileSync(binary, ["-nostdin", "-v", "error", ...args], {
		timeout: 30_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

beforeAll(() => {
	run([
		"-f",
		"lavfi",
		"-i",
		"aevalsrc=if(lt(t\\,0.5)\\,0\\,0.4*sin(2*PI*600*t)):s=48000:d=1.5",
		overlay.path,
	]);
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it("authorizes the overlay and rejects malformed parameters before reading files", async () => {
	const deny = vi.fn(async () => {
		throw new Error("Not approved");
	});
	await expect(
		resolveNativeAudioOverlay({ ...overlay, volume: Infinity }, 2, deny),
	).rejects.toThrow("Invalid");
	expect(deny).not.toHaveBeenCalled();
	await expect(resolveNativeAudioOverlay(overlay, 2, deny)).rejects.toThrow("Not approved");
	const region = { id: "a", audioPath: overlay.path, ...overlay };
	expect(getNativeAudioOverlay({ ...region, fadeOutMs: 20 }, overlay.path, 2)).toMatchObject({
		fadeOutMs: 20,
	});
	expect(getNativeAudioOverlay({ ...region, normalize: true }, overlay.path, 2)).toBeUndefined();
	expect(getNativeAudioOverlay(region, null, 2)).toBeUndefined();
});

it.each([
	0, 1, 2,
] as const)("mixes a trimmed mono overlay into a %i-channel source with the editor's timing, channel gain and silence", async (sourceChannels) => {
	const source = path.join(directory, `source-${sourceChannels}.mp4`);
	const output = path.join(directory, `mix-${sourceChannels}.mp4`);
	const args = ["-f", "lavfi", "-i", "color=s=64x64:r=24:d=2"];
	if (sourceChannels)
		args.push(
			"-f",
			"lavfi",
			"-i",
			`anullsrc=r=48000:cl=${sourceChannels === 1 ? "mono" : "stereo"}`,
			"-t",
			"2",
			"-c:a",
			"aac",
		);
	run([...args, "-c:v", "libx264", source]);
	expect(await probeOverlayChannels(probe, source)).toBe(sourceChannels);
	expect(await probeOverlayChannels(probe, overlay.path)).toBe(1);
	run(buildOverlayMixArgs(source, output, overlay, 2, sourceChannels, 1));
	const outputChannels = sourceChannels || 2;
	expect(await probeOverlayChannels(probe, output)).toBe(outputChannels);
	const pcm = run(["-i", output, "-map", "0:a", "-f", "f32le", "-"]);
	const level = (seconds: number, channel: number) => {
		let power = 0;
		for (let i = 0; i < 4800; i++) {
			const index = (Math.round(seconds * 48000) + i) * outputChannels + channel;
			power += pcm.readFloatLE(index * 4) ** 2;
		}
		return Math.sqrt(power / 4800);
	};
	for (let ch = 0; ch < outputChannels; ch++) {
		expect(level(0.2, ch)).toBeLessThan(0.001);
		expect(level(0.7, ch)).toBeCloseTo((0.4 * 0.5) / Math.sqrt(2), 2);
		expect(level(1.2, ch)).toBeLessThan(0.001);
	}
});

it("downmixes stereo into mono and applies the editor's soft limiter after summing", () => {
	const source = path.join(directory, "limiter-source.mp4");
	const clip = path.join(directory, "stereo.wav");
	const output = path.join(directory, "limited.mp4");
	run([
		"-f",
		"lavfi",
		"-i",
		"color=s=64x64:r=24:d=2",
		"-f",
		"lavfi",
		"-i",
		"aevalsrc=0.6*sin(2*PI*600*t):s=48000:d=2",
		"-c:v",
		"libx264",
		"-c:a",
		"alac",
		source,
	]);
	run([
		"-f",
		"lavfi",
		"-i",
		"aevalsrc=0.8*sin(2*PI*600*t)|0.2*sin(2*PI*600*t):s=48000:d=2",
		clip,
	]);
	const args = buildOverlayMixArgs(
		source,
		output,
		{ ...overlay, path: clip, startMs: 0, endMs: 2000, sourceStartMs: 0, volume: 1 },
		2,
		1,
		2,
	);
	// Inspect the mixer before lossy AAC introduces codec noise.
	args[args.indexOf("-c:a") + 1] = "alac";
	run(args);
	const pcm = run(["-ss", "1", "-i", output, "-t", "0.1", "-map", "0:a", "-f", "f32le", "-"]);
	let error = 0;
	for (let i = 0; i < 4800; i++) {
		const unclipped = 1.1 * Math.sin((2 * Math.PI * 600 * i) / 48000);
		const magnitude = Math.abs(unclipped);
		const limited =
			magnitude <= 0.9
				? unclipped
				: Math.sign(unclipped) *
					Math.min(0.985, 0.9 + 0.1 * Math.tanh((magnitude - 0.9) / 0.1));
		error += (pcm.readFloatLE(4 * i) - limited) ** 2;
	}
	expect(Math.sqrt(error / 4800)).toBeLessThan(0.0002);
});

it("matches linear fades, including overlapping fades, without changing clip placement", () => {
	const source = path.join(directory, "fade-source.mp4");
	run(["-f", "lavfi", "-i", "color=s=64x64:r=24:d=2", "-c:v", "libx264", source]);
	for (const fadeMs of [100, 400]) {
		const output = path.join(directory, `fade-${fadeMs}.mp4`);
		const args = buildOverlayMixArgs(
			source,
			output,
			{ ...overlay, fadeInMs: fadeMs, fadeOutMs: fadeMs },
			2,
			0,
			1,
		);
		args[args.indexOf("-c:a") + 1] = "alac";
		run(args);
		const pcm = run(["-i", output, "-map", "0:a", "-ac", "2", "-f", "f32le", "-"]);
		const fade = Math.min(fadeMs, 250) / 1000;
		let squaredError = 0;
		for (let sample = 0; sample < 96000; sample++) {
			const t = sample / 48000;
			const elapsed = t - 0.5;
			const envelope =
				elapsed >= 0 && elapsed < 0.5
					? Math.max(0, Math.min(1, elapsed / fade, (0.5 - elapsed) / fade))
					: 0;
			const expected = 0.2 * Math.sin(2 * Math.PI * 600 * (elapsed + 0.5)) * envelope;
			squaredError += (pcm.readFloatLE(sample * 8) - expected) ** 2;
		}
		expect(Math.sqrt(squaredError / 96000)).toBeLessThan(0.0002);
	}
});
