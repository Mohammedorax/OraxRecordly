import { afterEach, expect, it, vi } from "vitest";
import { sampleVideoAboveLabel } from "./recordingLabel";

afterEach(() => vi.unstubAllGlobals());

it("measures actual video pixels above a label without extracting a second scene", () => {
	const drawImage = vi.fn();
	const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }));
	vi.stubGlobal("document", {
		createElement: () => ({ getContext: () => ({ drawImage, getImageData }) }),
	});
	const frame = { width: 320, height: 180 } as HTMLCanvasElement;
	expect(sampleVideoAboveLabel(frame)).toBe(0);
	expect(drawImage).toHaveBeenCalledWith(frame, 0, 0, 320, 138, 0, 0, 32, 18);
	getImageData.mockReturnValueOnce({ data: new Uint8ClampedArray([128, 128, 128, 255]) });
	expect(sampleVideoAboveLabel(frame)).toBeCloseTo(128);
	getImageData.mockImplementationOnce(() => {
		throw new Error("unavailable");
	});
	expect(sampleVideoAboveLabel(frame)).toBeNull();
});
