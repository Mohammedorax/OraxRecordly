import { expect, test } from "@playwright/test";
import { installDesktopBridge } from "./bridge";

for (const [platform, shortcut] of [
	["win32", "Control+e"],
	["darwin", "Meta+e"],
] as const)
	test(
		platform + " open export with the keyboard and choose a kinetic caption preset",
		async ({ page }) => {
			await installDesktopBridge(page, "filmstrip.mp4", platform);
			await page.goto("/?windowType=editor");
			await expect(page.locator('[data-variant="clip"]')).toBeVisible({ timeout: 30000 });
			await page.keyboard.press(shortcut);
			const dialog = page.getByRole("dialog", { name: "Export", exact: true });
			await expect(dialog).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(dialog).toHaveCount(0);
			await page.getByRole("radio", { name: "Captions", exact: true }).click();
			await page.getByText("Default", { exact: true }).first().click();
			await expect(page.getByRole("option")).toHaveCount(48);
			await page.getByRole("option", { name: "Neon", exact: true }).click();
			await expect(page.getByText("Neon", { exact: true }).first()).toBeVisible();
		},
	);
