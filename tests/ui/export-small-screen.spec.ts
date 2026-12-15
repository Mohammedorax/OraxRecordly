import { expect, test } from "@playwright/test";
import { installDesktopBridge, installDesktopBridgeOverrides } from "./bridge";

for (const [locale, label, destination] of [
	["en", "Export", "Ask where to save"],
	["ar", "تصدير", "اسأل عن مكان الحفظ"],
] as const) {
	test(`export controls stay reachable in compact windows (${locale})`, async ({ page }) => {
		await page.setViewportSize({ width: 1024, height: 640 });
		await installDesktopBridge(page);
		await installDesktopBridgeOverrides(
			page,
			(language) => {
				localStorage.setItem("recordly.locale", language);
				window.electronAPI.getExportDirectory = async () => ({
					success: true,
					path: `C:\\Users\\مستخدم\\${"recordings".repeat(12)}`,
				});
			},
			locale,
		);
		await page.goto("/?windowType=editor");
		await page.getByRole("button", { name: label, exact: true }).click();
		const dialog = page.getByRole("dialog", { name: label, exact: true });
		const submit = dialog.getByRole("button", { name: `${label} MP4`, exact: true });
		await expect(submit).toBeInViewport({ ratio: 0.99 });
		await expect(dialog.getByText(/recordingsrecordings/)).toHaveCount(1);
		const add = dialog.getByRole("button", {
			name: locale === "ar" ? "إضافة الإعدادات" : "Add settings",
			exact: true,
		});
		const run = dialog.getByRole("button", {
			name: locale === "ar" ? "تشغيل القائمة" : "Run queue",
			exact: true,
		});
		const remove = dialog.getByRole("button", {
			name: locale === "ar" ? "إزالة العنصر 1" : "Remove item 1",
			exact: true,
		});
		await page.waitForFunction(() => (document.querySelector("video")?.videoWidth ?? 0) > 0);
		await add.click();
		await expect(run).toBeVisible();
		await expect(remove).toBeVisible();
		for (const scale of [1.25, 1.5, 2]) {
			await page.setViewportSize({
				width: Math.round(1024 / scale),
				height: Math.round(640 / scale),
			});
			await expect(submit).toBeInViewport({ ratio: 0.99 });
			const option = dialog.getByText(destination, { exact: true });
			await run.scrollIntoViewIfNeeded();
			await expect(run).toBeInViewport({ ratio: 0.99 });
			await option.scrollIntoViewIfNeeded();
			await expect(option).toBeInViewport({ ratio: 0.99 });
			await expect(submit).toBeInViewport({ ratio: 0.99 });
			const fits = await dialog.evaluate((element) =>
				[element, ...element.querySelectorAll("*")].every(
					(node) =>
						getComputedStyle(node).overflowY !== "auto" ||
						node.scrollWidth <= node.clientWidth + 1,
				),
			);
			expect(fits).toBe(true);
			await page.screenshot({
				path: test.info().outputPath(`export-${locale}-${scale}.png`),
				animations: "disabled",
			});
		}
		await remove.click();
		await expect(run).toHaveCount(0);
	});
}
