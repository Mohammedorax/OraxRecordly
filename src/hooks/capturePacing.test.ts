import { expect, it, vi } from "vitest";
import { capturePacing } from "./capturePacing";

function fixture() {
	const stats = { totalFrames: 0, discardedFrames: 0 };
	const applyConstraints = vi.fn(async (_constraints: MediaTrackConstraints) => {});
	const track = {
		stats,
		readyState: "live",
		applyConstraints,
		getConstraints: () => ({ width: { ideal: 3840 }, height: { ideal: 2160 } }),
	};
	const sample = capturePacing(track as unknown as MediaStreamTrack, 60);
	let time = 0;
	sample(true, time);
	const tick = (drops: number, frames = 30, active = true, late = false) => {
		if (!late) for (const offset of [250, 500, 750]) sample(active, time + offset);
		stats.totalFrames += frames;
		stats.discardedFrames += drops;
		time += 1000;
		sample(active, time);
	};
	return { tick, applyConstraints, track };
}

it("eases sustained capture pressure without resizing and recovers in steps", async () => {
	const { tick, applyConstraints } = fixture();
	tick(5);
	expect(applyConstraints).not.toHaveBeenCalled();
	tick(5);
	expect(applyConstraints).toHaveBeenCalledWith({
		width: { ideal: 3840 },
		height: { ideal: 2160 },
		frameRate: { ideal: 30, max: 30 },
	});
	for (const expected of [45, 60]) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		for (let i = 0; i < 13; i++) tick(0);
		expect(applyConstraints).toHaveBeenLastCalledWith(
			expect.objectContaining({ frameRate: { ideal: expected, max: expected } }),
		);
	}
});

it("responds to repeated late chunks only while frames are arriving", () => {
	const { tick, applyConstraints } = fixture();
	tick(0, 1, true, true);
	tick(0, 1, true, true);
	expect(applyConstraints).not.toHaveBeenCalled();
	tick(0, 28, true, true);
	tick(0, 28, true, true);
	expect(applyConstraints).toHaveBeenCalledOnce();
});

it("ignores sparse screen changes, pauses, resets and ended tracks", () => {
	const { tick, track, applyConstraints } = fixture();
	tick(4, 5);
	tick(4, 5);
	tick(8);
	tick(8, 30, false);
	tick(8);
	tick(8);
	track.stats.totalFrames = 0;
	tick(0, 0);
	tick(6);
	track.readyState = "ended";
	tick(6);
	expect(applyConstraints).not.toHaveBeenCalled();
});

it("does not overlap requests or retry a rejected constraint", async () => {
	const { tick, applyConstraints } = fixture();
	applyConstraints.mockRejectedValueOnce(new Error("unsupported"));
	tick(5);
	tick(5);
	tick(5);
	tick(5);
	await new Promise((resolve) => setTimeout(resolve, 0));
	tick(5);
	tick(5);
	tick(5);
	expect(applyConstraints).toHaveBeenCalledOnce();
});
