import { expect, test } from "@playwright/test";
import { installDesktopBridge } from "./bridge";

test("source comparison is transient and leaves the edited playhead undisturbed", async ({
	page,
}) => {
	await installDesktopBridge(page, "filmstrip.mp4");
	await page.goto("/?windowType=editor");
	const compare = page.getByRole("button", { name: /Hold to view the original frame/ });
	await expect(compare).toBeEnabled({ timeout: 30000 });
	await expect(page.locator('[data-variant="clip"]')).toHaveAttribute("data-end-ms", "6000");
	const source = page.locator('video[aria-hidden="true"]').first();
	await expect
		.poll(() =>
			source.evaluate(
				(element: HTMLVideoElement) =>
					element.readyState >= 2 && element.paused && !element.seeking,
			),
		)
		.toBe(true);
	const label = page.getByText("Original frame", { exact: true });
	const read = () =>
		source.evaluate((el: HTMLVideoElement) => [el.currentTime, el.paused, el.currentSrc]);
	const original = await read();
	expect(original[1]).toBe(true);
	await compare.focus();
	await page.keyboard.down("Space");
	await expect(label).toBeVisible();
	await expect(compare).toHaveAttribute("aria-pressed", "true");
	expect(await read()).toEqual(original);
	await page.keyboard.up("Space");
	await expect(label).toHaveCount(0);
	await compare.hover();
	await page.mouse.down();
	await expect(label).toBeVisible();
	await page.mouse.move(0, 0);
	await page.mouse.up();
	await expect(label).toHaveCount(0);
	await compare.focus();
	await page.keyboard.down("Enter");
	await expect(label).toBeVisible();
	await page.evaluate(() => window.dispatchEvent(new Event("blur")));
	await page.keyboard.up("Enter");
	await expect(label).toHaveCount(0);
	expect(await read()).toEqual(original);
});
