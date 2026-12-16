import { expect, test } from "@playwright/test";
import { installDesktopBridge, installDesktopBridgeOverrides } from "./bridge";

test("saved project queues survive reload, stay isolated and require manual start", async ({
	page,
}) => {
	await installDesktopBridge(page, "filmstrip.mp4");
	await installDesktopBridgeOverrides(page, () => {
		localStorage.setItem("recordly.locale", "en");
		const api = window.electronAPI;
		api.getAppSetting = (key) =>
			key === "editor.exportQueues.v1"
				? JSON.parse(localStorage.getItem(key) ?? "null")
				: null;
		api.setAppSetting = (key, value) => {
			if (key === "editor.exportQueues.v1") localStorage.setItem(key, JSON.stringify(value));
			return true;
		};
		api.loadCurrentProjectFile = async () => {
			const other = location.search.includes("other=1");
			return {
				success: true,
				path: other ? "/projects/Other.recordly" : "/projects/Private.recordly",
				project: {
					version: 1,
					projectId: other
						? "55555555-1111-4444-8888-000000000002"
						: "55555555-1111-4444-8888-000000000001",
					videoPath: location.origin + "/tests/ui/fixtures/filmstrip.mp4",
					editor: { padding: 12 },
				},
			};
		};
	});
	const open = async (other: boolean) => {
		await page.goto("/?windowType=editor&other=" + Number(other));
		await expect(page.locator('[data-variant="clip"]')).toHaveAttribute("data-end-ms", "6000", {
			timeout: 30000,
		});
		await page.getByRole("button", { name: "Export", exact: true }).click();
		await expect(page.getByRole("button", { name: "Add settings", exact: true })).toBeVisible();
	};
	const run = page.getByRole("button", { name: "Run queue", exact: true });
	await open(false);
	await page.getByRole("button", { name: "Add settings", exact: true }).click();
	await expect(run).toBeVisible();
	const stored = await page.evaluate(() => localStorage.getItem("editor.exportQueues.v1"));
	expect(stored).toContain("55555555-1111-4444-8888-000000000001");
	expect(stored).not.toMatch(/Private|filmstrip|projects\//);
	await open(true);
	await expect(run).toHaveCount(0);
	await open(false);
	await expect(run).toBeEnabled();
	await page.getByRole("button", { name: "Remove item 1", exact: true }).click();
	await expect(run).toHaveCount(0);
	expect(await page.evaluate(() => localStorage.getItem("editor.exportQueues.v1"))).toBe("[]");
});
