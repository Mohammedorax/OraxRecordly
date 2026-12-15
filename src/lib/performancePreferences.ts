import { useSyncExternalStore } from "react";
import type { PreviewQuality } from "@/components/video-editor/videoPlayback/adaptivePreview";
import { loadAppSetting, saveAppSetting } from "./appSettings";

export const previewQualities = [
	"auto",
	"full",
	"balanced",
	"performance",
	"economy",
] as const satisfies readonly PreviewQuality[];
export interface PerformancePreferences {
	previewQuality: PreviewQuality;
	previewProxy: boolean;
	reduceMotion: boolean;
	limitBackground: boolean;
}
const key = "performance.preferences.v1";
export function normalizePerformancePreferences(value: unknown): PerformancePreferences {
	const data =
		value && typeof value === "object" ? (value as Partial<PerformancePreferences>) : {};
	return {
		previewQuality: previewQualities.find((q) => q === data.previewQuality) ?? "auto",
		previewProxy: data.previewProxy === true,
		reduceMotion: data.reduceMotion === true,
		limitBackground: data.limitBackground !== false,
	};
}
export function cacheBudgetMiB(memoryGiB: number) {
	return memoryGiB >= 32 ? 512 : memoryGiB >= 16 ? 384 : memoryGiB >= 8 ? 192 : 96;
}
let current: PerformancePreferences | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
export function getPerformancePreferences() {
	current ??= normalizePerformancePreferences(loadAppSetting(key));
	return current;
}
export function usePerformancePreferences() {
	return useSyncExternalStore(subscribe, getPerformancePreferences, getPerformancePreferences);
}
export function updatePerformancePreferences(patch: Partial<PerformancePreferences>) {
	const next = normalizePerformancePreferences({ ...getPerformancePreferences(), ...patch });
	if (!saveAppSetting(key, next)) return false;
	current = next;
	for (const notify of listeners) notify();
	return true;
}
