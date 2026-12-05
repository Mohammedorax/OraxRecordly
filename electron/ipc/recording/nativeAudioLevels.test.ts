import { expect, it, vi } from "vitest";
import { splitNativeCaptureOutput } from "./nativeAudioLevels";

it("extracts independent level events without adding them to the capture log", () => {
	const emit = vi.fn();
	const read = splitNativeCaptureOutput(emit);
	expect(read("Recording started\nRECORDLY_AUDIO_LE")).toBe("Recording started\n");
	expect(read("VEL microphone 31\r\nRECORDLY_AUDIO_LEVEL system 76\n")).toBe("");
	expect(emit.mock.calls).toEqual([
		[{ source: "microphone", level: 31 }],
		[{ source: "system", level: 76 }],
	]);
	expect(read("RECORDLY_AUDIO_LEVEL system 101\nRecording stopped\n")).toBe(
		"Recording stopped\n",
	);
	expect(emit).toHaveBeenCalledTimes(2);
});
