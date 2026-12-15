import { expect, test } from "@playwright/test";
import { installDesktopBridge, installDesktopBridgeOverrides } from "./bridge";

test("Linux microphone processing persists independently of microphone permission", async ({
	page,
}) => {
	await installDesktopBridge(page, "preview.mp4", "linux");
	await installDesktopBridgeOverrides(page, () => {
		window.electronAPI.getRecordingPreferences = async () => ({
			success: true,
			microphoneEnabled: false,
			systemAudioEnabled: false,
			microphoneVoiceProcessing: localStorage.getItem("test.voiceProcessing") !== "false",
		});
		window.electronAPI.setRecordingPreferences = async (patch) => {
			if (typeof patch.microphoneVoiceProcessing === "boolean") {
				localStorage.setItem(
					"test.voiceProcessing",
					String(patch.microphoneVoiceProcessing),
				);
			}
			return { success: true };
		};
	});
	await page.goto("/?windowType=hud-overlay");
	const microphone = page.getByRole("button", { name: "Enable microphone", exact: true });
	const processing = page.getByRole("button", { name: "Reduce microphone noise and echo" });
	await microphone.click();
	await expect(processing).toHaveAttribute("aria-pressed", "true");
	await processing.click();
	await expect(processing).toHaveAttribute("aria-pressed", "false");
	await page.reload();
	await microphone.click();
	await expect(processing).toHaveAttribute("aria-pressed", "false");
});
