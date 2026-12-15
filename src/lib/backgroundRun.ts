import { loadAppSetting, saveAppSetting } from "./appSettings";

/**
 * Shared key for the "keep running after the windows are closed" preference.
 *
 * The main process reads the same key straight from the app settings file, so the
 * choice applies to the very next window close and survives a restart.
 */
export const BACKGROUND_RUN_SETTING_KEY = "recordly.runInBackground";

/** Whether Recordly should stay in the notification area after closing its windows. */
export function backgroundRunEnabled(value: unknown): boolean {
	return value == null || value === true;
}

export function loadBackgroundRunPreference(): boolean {
	return backgroundRunEnabled(loadAppSetting(BACKGROUND_RUN_SETTING_KEY));
}

export function saveBackgroundRunPreference(enabled: boolean): boolean {
	return saveAppSetting(BACKGROUND_RUN_SETTING_KEY, enabled === true);
}
