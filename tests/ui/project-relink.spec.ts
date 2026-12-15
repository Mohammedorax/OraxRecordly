import { expect, test } from "@playwright/test";
import { installDesktopBridge, installDesktopBridgeOverrides } from "./bridge";

test("a missing recording can be located after cancelling the first attempt", async ({ page }) => {
	await installDesktopBridge(page);
	await installDesktopBridgeOverrides(page, () => {
		const projectPath = "/projects/Moved clip.recordly";
		window.electronAPI.getCurrentVideoPath = async () => ({ success: false });
		window.electronAPI.listProjectFiles = async () => ({
			success: true,
			entries: [
				{
					path: projectPath,
					name: "Moved clip",
					updatedAt: 1758000000000,
					thumbnailPath: null,
					isCurrent: false,
					isInProjectsDirectory: true,
				},
			],
		});
		let attempts = 0;
		// The second open restores a backup into its own project before locating the media.
		window.electronAPI.openProjectFileAtPath = async () => ({
			success: false,
			code: "media-missing",
			path: attempts === 0 ? projectPath : "/projects/Recovered Project.recordly",
		});
		window.electronAPI.relinkProjectRecording = async (filePath, labels) => {
			document.documentElement.dataset.relinkProject = filePath;
			document.documentElement.dataset.relinkLabel = labels.locate;
			if (++attempts === 1) return { success: false, canceled: true };
			return {
				success: true,
				path: filePath,
				project: {
					version: 1,
					videoPath: `${location.origin}/tests/ui/fixtures/preview.mp4`,
					editor: {},
				},
			};
		};
	});

	await page.goto("/?windowType=editor");
	const dashboard = page.getByRole("dialog", { name: "Projects dashboard" });
	const entry = dashboard.getByRole("button", { name: "Moved clip", exact: true });
	await entry.click();
	await expect(page.locator("html")).toHaveAttribute(
		"data-relink-project",
		"/projects/Moved clip.recordly",
	);
	await expect(page.locator("html")).toHaveAttribute("data-relink-label", "Locate recording");
	await expect(dashboard).toBeVisible();
	await entry.click();
	await expect(dashboard).not.toBeVisible();
	await expect(page.locator("html")).toHaveAttribute(
		"data-relink-project",
		"/projects/Recovered Project.recordly",
	);
	await expect(page.getByRole("button", { name: "Rename project" })).toBeVisible();
});
