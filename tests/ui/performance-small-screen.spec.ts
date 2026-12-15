import { expect, test } from "@playwright/test";
import { installDesktopBridge, installDesktopBridgeOverrides } from "./bridge";

for (const [locale, dashboard, settings, performance, measure] of [
	["ar", "لوحة المشاريع", "الإعدادات", "الأداء", "قياس الآن"],
	["en", "Projects dashboard", "Settings", "Performance", "Measure now"],
] as const) {
	test(`performance settings remain reachable at 200% (${locale})`, async ({ page }) => {
		await page.setViewportSize({ width: 512, height: 320 });
		await installDesktopBridge(page);
		await installDesktopBridgeOverrides(
			page,
			(language) => {
				localStorage.setItem("recordly.locale", language);
				localStorage.setItem("recordly.open-dashboard", String(Date.now()));
				window.electronAPI.getCurrentVideoPath = async () => ({ success: false });
				window.electronAPI.getPerformanceSnapshot = async () => ({
					memoryMiB: 327,
					systemGiB: 8,
					processCount: 5,
					cpuPercent: 1.2,
				});
			},
			locale,
		);
		await page.goto("/?windowType=editor");
		const home = page.getByRole("dialog", { name: dashboard });
		const nav = home.getByRole("button", { name: settings, exact: true });
		await expect(nav).toBeVisible();
		await page.screenshot({
			path: test.info().outputPath("library.png"),
			animations: "disabled",
		});
		await nav.click();
		await home.getByRole("row", { name: performance, exact: true }).click();
		const option = home.getByRole("row", { name: /720p/ });
		await option.click();
		await expect(option).toHaveAttribute("aria-selected", "true");
		const proxy = home.getByRole("switch", {
			name: locale === "ar" ? "تسريع معاينة فيديو 4K" : "Speed up 4K previews",
		});
		await expect(proxy).not.toBeChecked();
		await proxy.locator("xpath=ancestor::label[1]").click();
		await expect(proxy).toBeChecked();
		await proxy.press("Space");
		await expect(proxy).not.toBeChecked();
		await expect(option).toHaveAttribute("aria-selected", "true");
		const limits = home.getByRole("combobox");
		await expect(limits).toHaveCount(3);
		for (const [index, value] of ["15", "500", "5"].entries()) {
			const limit = limits.nth(index);
			await expect(limit).toHaveValue("0");
			await limit.selectOption(value);
			await expect(limit).toHaveValue(value);
		}
		await expect(option).toHaveAttribute("aria-selected", "true");
		await page.screenshot({
			path: test.info().outputPath("quality.png"),
			animations: "disabled",
		});
		const diagnostics = home.getByRole("button", { name: measure });
		await diagnostics.click();
		const memory = home.getByText("327 MiB");
		await memory.scrollIntoViewIfNeeded();
		await expect(memory).toBeInViewport({ ratio: 0.99 });
		await expect(nav).toBeInViewport({ ratio: 0.99 });
		await expect(home.getByRole("main")).toHaveJSProperty("scrollLeft", 0);
		expect(
			await home.getByRole("main").evaluate((node) => node.scrollWidth - node.clientWidth),
		).toBeLessThanOrEqual(1);
	});
}
