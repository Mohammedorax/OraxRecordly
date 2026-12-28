import { expect, it } from "vitest";
import { PreviewPressure, reliefWindow } from "./previewPressure";

function monitor() {
	const meter = new PreviewPressure();
	let time = 0;
	let at = 0;
	let total = 0;
	let lost = 0;
	const sample = (drops: number, step = 1, rate = 1, delay = 1000) => {
		at += delay;
		time += step;
		total += 60 * rate;
		lost += drops;
		return meter.sample({ at, time, rate, total, lost });
	};
	sample(0);
	return { meter, sample };
}

it("suppresses transient startup loss but still responds to stalls and sustained loss", () => {
	const meter = new PreviewPressure();
	let lost = 0;
	const sample = (n: number, drops: number, speed = 1) => {
		lost += drops;
		return meter.sample({ at: n * 1000, time: n * speed, rate: 1, total: n * 60, lost }, n < 6);
	};
	for (let i = 0; i < 6; i++) expect(sample(i, 20)).toBe(false);
	expect(sample(6, 0)).toBe(false);
	meter.reset();
	for (let i = 0; i < 6; i++) expect(sample(i, 20)).toBe(false);
	expect(sample(6, 20)).toBe(true);
	meter.reset();
	for (let i = 0; i < 3; i++) expect(sample(i, 0, 0.5)).toBe(false);
	expect(sample(3, 0, 0.5)).toBe(true);
});

it("waits for sustained decoder loss or lag without charging surplus frames", () => {
	const { sample, meter } = monitor();
	expect(sample(30)).toBe(false);
	expect(sample(30)).toBe(false);
	expect(sample(30)).toBe(true);
	meter.reset();
	for (let i = 0; i < 20; i++) expect(sample(60, 2, 2)).toBe(false);
	expect(sample(0, 0.4)).toBe(false);
	expect(sample(0, 0.4)).toBe(false);
	expect(sample(0, 0.4)).toBe(false);
	expect(sample(0, 0.4)).toBe(true);
});

it("forgets transient loss after recovery, a seek or a suspended timer", () => {
	const { sample } = monitor();
	for (const event of [() => sample(0), () => sample(12, 40), () => sample(12, 1, 1, 7000)]) {
		expect(sample(20)).toBe(false);
		expect(sample(20)).toBe(false);
		expect(event()).toBe(false);
		expect(sample(20)).toBe(false);
		expect(sample(0, -1)).toBe(false);
	}
});

it("prepares at most the adjacent window and avoids late jobs near EOF", () => {
	expect(reliefWindow(30, 35, 300, 1)).toBe(60);
	expect(reliefWindow(30, 35, 60, 1)).toBe(30);
	expect(reliefWindow(30, 55, 60, 1)).toBeNull();
	expect(reliefWindow(30, 56, 74, 2)).toBeNull();
});
