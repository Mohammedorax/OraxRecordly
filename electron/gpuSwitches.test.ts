import { describe, expect, it } from "vitest";

import { getGpuSwitches, shouldUseLinuxAngle } from "./gpuSwitches";

describe("shouldUseLinuxAngle", () => {
	it("does not force ANGLE in a Wayland session", () => {
		expect(
			shouldUseLinuxAngle({
				XDG_SESSION_TYPE: "wayland",
				WAYLAND_DISPLAY: "wayland-0",
			}),
		).toBe(false);
	});

	it("does not force ANGLE when Wayland is explicitly requested via Ozone", () => {
		expect(
			shouldUseLinuxAngle({
				OZONE_PLATFORM: "wayland",
				XDG_SESSION_TYPE: "x11",
			}),
		).toBe(false);
	});

	it("falls back to Electron's ozone hint when OZONE_PLATFORM is invalid", () => {
		expect(
			shouldUseLinuxAngle({
				OZONE_PLATFORM: "auto",
				ELECTRON_OZONE_PLATFORM_HINT: "wayland",
				XDG_SESSION_TYPE: "x11",
			}),
		).toBe(false);
	});

	it("selects ANGLE in an X11 session", () => {
		expect(shouldUseLinuxAngle({ XDG_SESSION_TYPE: "x11" })).toBe(true);
	});

	it("selects ANGLE when x11 is explicitly requested via Electron's ozone hint", () => {
		expect(
			shouldUseLinuxAngle({
				ELECTRON_OZONE_PLATFORM_HINT: "x11",
				WAYLAND_DISPLAY: "wayland-0",
			}),
		).toBe(true);
	});
});

describe("getGpuSwitches", () => {
	it("returns the Linux VAAPI workaround without forcing ANGLE on Wayland", () => {
		expect(
			getGpuSwitches("linux", {
				XDG_SESSION_TYPE: "wayland",
				WAYLAND_DISPLAY: "wayland-0",
			}),
		).toEqual({
			useGl: undefined,
			disableFeatures: ["VaapiVideoDecoder", "VaapiVideoEncoder"],
			// Without these, a portal capture answers with no audio track at all and
			// the recording silently has no system sound on Linux.
			enableFeatures: ["WebRTCPipeWireCapturer", "PulseaudioLoopbackForScreenShare"],
		});
	});

	it("returns the supported ANGLE implementation on Linux X11", () => {
		expect(getGpuSwitches("linux", { XDG_SESSION_TYPE: "x11" })).toEqual({
			useGl: "angle",
			disableFeatures: ["VaapiVideoDecoder", "VaapiVideoEncoder"],
			enableFeatures: ["WebRTCPipeWireCapturer", "PulseaudioLoopbackForScreenShare"],
		});
	});

	it("keeps the other platforms free of the Linux audio switches", () => {
		expect(getGpuSwitches("win32", {}).enableFeatures).toBeUndefined();
		expect(getGpuSwitches("darwin", {}).enableFeatures).toBeUndefined();
	});
});
