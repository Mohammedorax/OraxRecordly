import { expect, test } from "@playwright/test";
import { installDesktopBridge, installDesktopBridgeOverrides } from "./bridge";

test("recording pauses the editor and leaves playback paused after capture", async ({ page }) => {
	await installDesktopBridge(page, "filmstrip.mp4");
	await installDesktopBridgeOverrides(page, () => {
		window.electronAPI.onRecordingStateChanged = (callback) => {
			const on = (event: Event) =>
				callback({ recording: (event as CustomEvent<boolean>).detail, sourceName: "QA" });
			window.addEventListener("qa-capture", on);
			return () => window.removeEventListener("qa-capture", on);
		};
	});
	await page.goto("/?windowType=editor");
	await expect(page.locator('[data-variant="clip"]')).toHaveAttribute("data-end-ms", "6000", {
		timeout: 30000,
	});
	const source = page.locator('video[aria-hidden="true"]').first();
	const capture = (active: boolean) =>
		page.evaluate(
			(detail) => window.dispatchEvent(new CustomEvent("qa-capture", { detail })),
			active,
		);
	await expect
		.poll(() => source.evaluate((v: HTMLVideoElement) => v.readyState >= 2 && !v.seeking))
		.toBe(true);
	await page.getByRole("button", { name: "Play", exact: true }).click();
	await expect
		.poll(() => source.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0))
		.toBe(true);
	await capture(true);
	await expect
		.poll(() => source.evaluate((v: HTMLVideoElement) => v.paused && !v.ended), {
			timeout: 2500,
		})
		.toBe(true);
	await capture(false);
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
	expect(await source.evaluate((v: HTMLVideoElement) => v.paused && !v.ended)).toBe(true);
});
