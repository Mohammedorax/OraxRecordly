import type { Rectangle } from "electron";

// An empty shape restores the full rectangle in Electron. Keep the previous
// shape until the controls have measurable bounds, including during transitions.
export function hudShape(value: unknown, width: number, height: number): Rectangle[] {
	if (!Array.isArray(value) || value.length > 32) return [];
	const result: Rectangle[] = [];
	for (const rect of value) {
		if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return [];
		const [left, top, right, bottom] = rect;
		const x = Math.max(0, Math.floor(left));
		const y = Math.max(0, Math.floor(top));
		const w = Math.min(width, Math.ceil(right)) - x;
		const h = Math.min(height, Math.ceil(bottom)) - y;
		if (w > 0 && h > 0) result.push({ x, y, width: w, height: h });
	}
	return result;
}
