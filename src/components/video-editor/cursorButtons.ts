import type { CursorClickEffectStyle } from "./types";
export type CursorEffects = Partial<Record<"right" | "middle", CursorClickEffectStyle>> & {
	constantSize?: boolean;
};
export function normalizeCursorEffects(value: unknown): CursorEffects | undefined {
	if (!value || typeof value !== "object") return;
	const result: CursorEffects = {};
	if ((value as CursorEffects).constantSize === true) result.constantSize = true;
	for (const button of ["right", "middle"] as const) {
		const effect = (value as CursorEffects)[button];
		if (effect === "none" || effect === "spotlight" || effect === "ripple" || effect === "echo")
			result[button] = effect;
	}
	return Object.keys(result).length ? result : undefined;
}
export function clickEffectForButton(
	fallback: CursorClickEffectStyle,
	buttons: CursorEffects | undefined,
	action?: string,
) {
	if (action === "right-click") return buttons?.right ?? fallback;
	if (action === "middle-click") return buttons?.middle ?? fallback;
	return fallback;
}

export function cursorZoomCompensation(zoom: number, constant?: boolean) {
	return constant && Number.isFinite(zoom) && zoom > 0 ? 1 / zoom : 1;
}
