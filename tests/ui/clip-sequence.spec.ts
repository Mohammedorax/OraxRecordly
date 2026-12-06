import { expect, type Locator, type Page, test } from "@playwright/test";
import { installDesktopBridge } from "./bridge";

const clipsFor = (page: Page) => page.locator('[data-variant="clip"]');
const sourceTime = (page: Page) =>
	page
		.locator('video[aria-hidden="true"]')
		.evaluate((video: HTMLVideoElement) => video.currentTime);
const spanFor = async (item: Locator) => ({
	start: Number(await item.getAttribute("data-start-ms")),
	end: Number(await item.getAttribute("data-end-ms")),
});

async function seekInsideClip(page: Page, clip: Locator, fraction: number) {
	const box = (await clip.locator(".timeline-block").boundingBox())!;
	const row = (await page.locator('[data-timeline-row="row-clip"]').boundingBox())!;
	await page.mouse.click(box.x + box.width * fraction, row.y - 8);
}

async function splitInsideClip(page: Page, clip: Locator, fraction: number) {
	const count = await clipsFor(page).count();
	await seekInsideClip(page, clip, fraction);
	await page.getByRole("button", { name: "Split Clip (C)", exact: true }).click();
	await expect(clipsFor(page)).toHaveCount(count + 1);
}

async function dragLeftEdge(page: Page, clip: Locator, deltaPx: number) {
	const box = (await clip.boundingBox())!;
	await page.mouse.move(box.x + 2, box.y + 20);
	await page.mouse.down();
	await page.mouse.move(box.x + 2 + deltaPx, box.y + 20, { steps: 12 });
	await page.mouse.up();
}

async function makeThreeClips(page: Page) {
	const clips = clipsFor(page);
	await splitInsideClip(page, clips.first(), 1 / 3);
	await splitInsideClip(page, clips.nth(1), 1 / 2);
}

test.beforeEach(async ({ page }) => {
	await installDesktopBridge(page, "filmstrip.mp4");
	await page.goto("/?windowType=editor");
	await expect(clipsFor(page)).toHaveAttribute("data-end-ms", "6000", { timeout: 20000 });
});

test("left trimming keeps both gutter edges at one timestamp and can reveal footage again", async ({
	page,
}) => {
	const clips = clipsFor(page);
	await splitInsideClip(page, clips.first(), 0.5);
	const first = clips.nth(0);
	const second = clips.nth(1);
	const cut = (await spanFor(first)).end;
	await dragLeftEdge(page, second, 60);
	await expect.poll(async () => (await spanFor(second)).end).toBeLessThan(5900);
	const trimmed = await spanFor(second);
	expect(trimmed.start).toBe(cut);
	await expect(first).toHaveAttribute("data-end-ms", String(cut));
	const removedMs = 6000 - trimmed.end;
	const row = (await page.locator('[data-timeline-row="row-clip"]').boundingBox())!;
	const left = (await first.locator(".timeline-block").boundingBox())!;
	const right = (await second.locator(".timeline-block").boundingBox())!;
	for (const x of [left.x + left.width + 2, right.x - 2]) {
		await page.mouse.click(x, row.y - 8);
		await expect(page.getByTestId("playhead-cap")).toHaveAttribute(
			"aria-label",
			`Playhead ${(cut / 1000).toFixed(1)}s`,
		);
		await expect.poll(() => sourceTime(page)).toBeCloseTo((cut + removedMs) / 1000, 2);
	}
	// Clip resizing maps its visible body to its full media span, excluding the gutter.
	const restorePixels = (removedMs / (trimmed.end - trimmed.start)) * right.width;
	await dragLeftEdge(page, second, -restorePixels);
	await expect.poll(async () => Math.abs((await spanFor(second)).end - 6000)).toBeLessThan(12);
	await expect(second).toHaveAttribute("data-start-ms", String(cut));
	const restored = (await second.locator(".timeline-block").boundingBox())!;
	await page.mouse.click(restored.x - 2, row.y - 8);
	await expect.poll(() => sourceTime(page)).toBeCloseTo(cut / 1000, 1);
});

test("dragging the first clip past the middle clip inserts between its neighbors", async ({
	page,
}) => {
	await makeThreeClips(page);
	const clips = clipsFor(page);
	const before = await Promise.all([
		spanFor(clips.nth(0)),
		spanFor(clips.nth(1)),
		spanFor(clips.nth(2)),
	]);
	const first = (await clips.nth(0).boundingBox())!;
	const second = (await clips.nth(1).boundingBox())!;
	await page.mouse.move(first.x + first.width / 2, first.y + 20);
	await page.mouse.down();
	await page.mouse.move(second.x + second.width / 2 + 15, second.y + 20, { steps: 16 });
	await page.mouse.up();
	const expectedOrder = [before[1], before[0], before[2]];
	for (let index = 0; index < 3; index += 1) {
		await seekInsideClip(page, clips.nth(index), 0.5);
		await expect
			.poll(() => sourceTime(page))
			.toBeCloseTo((expectedOrder[index].start + expectedOrder[index].end) / 2000, 1);
	}
	const after = await Promise.all([
		spanFor(clips.nth(0)),
		spanFor(clips.nth(1)),
		spanFor(clips.nth(2)),
	]);
	expect(after[0].start).toBe(0);
	expect(after[0].end).toBe(after[1].start);
	expect(after[1].end).toBe(after[2].start);
	expect(after[2].end).toBe(6000);
});

test("clip deletion and undo ripple connected annotations and imported audio together", async ({
	page,
}) => {
	await makeThreeClips(page);
	const clips = clipsFor(page);
	const removedDuration = (await spanFor(clips.first())).end;
	await seekInsideClip(page, clips.nth(2), 0.25);
	await page.getByRole("button", { name: "Add Layer", exact: true }).click();
	await page.getByRole("menuitem", { name: "Annotation", exact: true }).click();
	const annotation = page.locator('[data-variant="annotation"]');
	await expect(annotation).toHaveCount(1);
	await page.evaluate(() => {
		window.electronAPI.openAudioFilePicker = async () => ({
			success: true,
			path: `${location.origin}/tests/ui/fixtures/filmstrip.mp4`,
		});
	});
	await page.getByRole("button", { name: "Add Layer", exact: true }).click();
	await page.getByRole("menuitem", { name: "Audio", exact: true }).click();
	const audio = page.locator('[data-variant="audio"]');
	await expect(audio).toHaveCount(1);
	const annotationBefore = await spanFor(annotation);
	const audioBefore = await spanFor(audio);
	await clips.first().click({ position: { x: 50, y: 20 } });
	await page.keyboard.press("Delete");
	await expect(clips).toHaveCount(2);
	await expect(annotation).toHaveAttribute(
		"data-start-ms",
		String(annotationBefore.start - removedDuration),
	);
	await expect(audio).toHaveAttribute(
		"data-start-ms",
		String(audioBefore.start - removedDuration),
	);
	await expect(audio).toHaveAttribute("data-end-ms", String(audioBefore.end - removedDuration));
	await expect(clips.last()).toHaveAttribute("data-end-ms", String(6000 - removedDuration));
	await page.keyboard.press("Meta+z");
	await expect(clips).toHaveCount(3);
	await expect(annotation).toHaveAttribute("data-start-ms", String(annotationBefore.start));
	await expect(annotation).toHaveAttribute("data-end-ms", String(annotationBefore.end));
	await expect(audio).toHaveAttribute("data-start-ms", String(audioBefore.start));
	await expect(audio).toHaveAttribute("data-end-ms", String(audioBefore.end));
	await expect(clips.last()).toHaveAttribute("data-end-ms", "6000");
});

test("split and trim imported audio independently from the picture", async ({ page }) => {
	await page.route(/\/tests\/ui\/fixtures\/(audio-cut|replacement)\.m4a$/, (route) =>
		route.fulfill({ path: "tests/ui/fixtures/audio-cut.m4a", contentType: "audio/mp4" }),
	);
	await page.evaluate(() => {
		window.electronAPI.openAudioFilePicker = async () => ({
			success: true,
			path: `${location.origin}/tests/ui/fixtures/audio-cut.m4a`,
		});
	});
	await page.getByRole("button", { name: "Add Layer", exact: true }).click();
	await page.getByRole("menuitem", { name: "Audio", exact: true }).click();
	const audio = page.locator('[data-variant="audio"]');
	await expect(audio).toHaveCount(1);
	const clip = clipsFor(page);
	await seekInsideClip(page, clip, 0.5);
	await audio.click();
	await page.getByRole("button", { name: "Split Clip (C)", exact: true }).click();
	await expect(audio).toHaveCount(2);
	await expect(clip).toHaveCount(1);
	const right = audio.last();
	const initial = await spanFor(right);
	expect(initial.start).toBeGreaterThan(0);
	expect(initial.end).toBe(6000);
	await dragLeftEdge(page, right, 45);
	await expect.poll(async () => (await spanFor(right)).start).toBeGreaterThan(initial.start + 20);
	await expect(right).toHaveAttribute("data-end-ms", "6000");
	await right.click({ position: { x: 25, y: 15 } });
	const fadeIn = page.getByRole("slider", { name: "Fade in", exact: true });
	const fadeOut = page.getByRole("slider", { name: "Fade out", exact: true });
	await fadeIn.press("ArrowRight");
	await fadeOut.press("ArrowRight");
	await expect(fadeIn).toHaveValue("50");
	await expect(fadeOut).toHaveValue("50");

	const trimmed = await spanFor(right);
	await page.evaluate(() => {
		window.electronAPI.openAudioFilePicker = async () => ({
			success: true,
			path: `${location.origin}/tests/ui/fixtures/replacement.m4a`,
		});
	});
	const replacementLoaded = page.waitForResponse(
		(response) => response.url().endsWith("/replacement.m4a") && response.ok(),
	);
	await page.getByRole("button", { name: "Relink audio file", exact: true }).click();
	await replacementLoaded;
	await expect(
		page.getByRole("button", { name: "Relink audio file", exact: true }),
	).toBeEnabled();
	expect(await spanFor(right)).toEqual(trimmed);

	await page.getByRole("button", { name: "Delete Audio", exact: true }).click();
	await expect(audio).toHaveCount(1);
	await expect(clip).toHaveCount(1);
	await page.keyboard.press("Meta+z");
	await expect(audio).toHaveCount(2);
});

test("speech enhancement is optional and custom changes process only on Apply", async ({
	page,
}) => {
	await page.route(/\/tests\/ui\/fixtures\/(audio-cut|enhanced)\.m4a$/, (route) =>
		route.fulfill({ path: "tests/ui/fixtures/audio-cut.m4a", contentType: "audio/mp4" }),
	);
	await page.evaluate(() => {
		const calls: Array<{ path: string; options: unknown }> = [];
		Object.assign(window, { speechCalls: calls });
		window.electronAPI.openAudioFilePicker = async () => ({
			success: true,
			path: `${location.origin}/tests/ui/fixtures/audio-cut.m4a`,
		});
		window.electronAPI.enhanceSpeechAudio = async (path, options) => {
			calls.push({ path, options });
			return { success: true, path: `${location.origin}/tests/ui/fixtures/enhanced.m4a` };
		};
	});
	await page.getByRole("button", { name: "Add Layer", exact: true }).click();
	await page.getByRole("menuitem", { name: "Audio", exact: true }).click();
	await page.locator('[data-variant="audio"]').click();
	const toggle = page.getByRole("switch", { name: "Enhance speech", exact: true });
	await expect(toggle).not.toBeChecked();
	await page.getByText("Customize speech enhancement", { exact: true }).click();
	const slider = page.getByRole("slider", { name: "Noise reduction", exact: true });
	await expect(slider).toHaveValue("6");
	await slider.press("ArrowRight");
	await expect(slider).toHaveValue("7");
	const calls = () =>
		page.evaluate(() => (window as unknown as { speechCalls: unknown[] }).speechCalls);
	expect(await calls()).toHaveLength(0);
	await toggle.press("Space");
	await expect(toggle).toBeChecked();
	await expect.poll(async () => (await calls()).length).toBe(1);
	await slider.press("ArrowRight");
	await expect(slider).toHaveValue("8");
	await page.screenshot({ path: test.info().outputPath("speech-settings.png") });
	expect(await calls()).toHaveLength(1);
	await page.getByRole("button", { name: "Apply enhancement settings", exact: true }).click();
	await expect.poll(async () => (await calls()).length).toBe(2);
	const requests = (await calls()) as Array<{
		path: string;
		options: { noiseReductionDb: number };
	}>;
	expect(requests[1].path).toContain("/audio-cut.m4a");
	expect(requests[1].options.noiseReductionDb).toBe(8);
	await toggle.press("Space");
	await expect(toggle).not.toBeChecked();
	expect(await calls()).toHaveLength(2);
});
