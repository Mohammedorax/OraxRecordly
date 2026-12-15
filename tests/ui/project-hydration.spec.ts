import { expect, test } from "@playwright/test";
import { installDesktopBridge, installDesktopBridgeOverrides } from "./bridge";

test.beforeEach(async ({ page }) => {
	await installDesktopBridge(page, "filmstrip.mp4");
	await installDesktopBridgeOverrides(page, () => {
		window.electronAPI.loadCurrentProjectFile = async () => ({
			success: true,
			path: "/projects/Upgrade.recordly",
			project: {
				version: 1,
				projectId: "test-project",
				videoPath: location.origin + "/tests/ui/fixtures/filmstrip.mp4",
				editor: { padding: 12 },
			},
		});
	});
	await page.goto("/?windowType=editor");
	const clips = page.locator('[data-variant="clip"]');
	await expect(clips).toHaveAttribute("data-end-ms", "6000", { timeout: 30000 });
	// Wait through the 750ms debounce and expose any automatic migration write.
	await page.waitForTimeout(1600);
	const root = page.locator("html");
	expect(await root.getAttribute("data-project-saves")).toBeNull();
	expect(await root.getAttribute("data-project-creates")).toBeNull();
});

test("editing a legacy project triggers one autosave", async ({ page }) => {
	const root = page.locator("html");
	await page.getByRole("button", { name: "Add Zoom (Z)", exact: true }).click();
	await expect(root).toHaveAttribute("data-project-saves", "1");
	await page.waitForTimeout(1500);
	await expect(root).toHaveAttribute("data-project-saves", "1");
	expect(await root.getAttribute("data-project-creates")).toBeNull();
});

test("returning to the dashboard without editing preserves a legacy project", async ({ page }) => {
	const root = page.locator("html");
	await page.getByRole("button", { name: "Home", exact: true }).click();
	await expect(page.getByRole("dialog", { name: "Projects dashboard" })).toBeVisible();
	expect(await root.getAttribute("data-project-saves")).toBeNull();
	expect(await root.getAttribute("data-project-creates")).toBeNull();
});
