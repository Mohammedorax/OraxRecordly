import { BrowserWindow } from "electron";
import { registerAnnouncementHandlers } from "./register/announcements";
import { registerAssetHandlers } from "./register/assets";
import { registerCaptionHandlers } from "./register/captions";
import { registerClipboardHandlers } from "./register/clipboard";
import { registerExportHandlers } from "./register/export";
import { registerKeycastHandlers } from "./register/keycast";
import { registerPermissionHandlers } from "./register/permissions";
import { registerPreviewProxyHandlers } from "./register/previewProxy";
import { registerProjectHandlers } from "./register/project";
import { registerRecordingHandlers } from "./register/recording";
import { registerScreenshotHandlers } from "./register/screenshot";
import { registerScreenshotLibraryHandlers } from "./register/screenshotLibrary";
import { registerScreenshotSettingsHandlers } from "./register/screenshots";
import { registerSettingsHandlers } from "./register/settings";
import { registerSourceHandlers } from "./register/sources";
import { registerStartupHandlers } from "./register/startup";
import { registerSystemWallpaperHandlers } from "./register/systemWallpapers";
import {
	selectedSource,
	setNativeScreenRecordingActive,
	setWindowsCapturePaused,
	setWindowsCaptureProcess,
	setWindowsCaptureStopRequested,
	setWindowsCaptureTargetPath,
	setWindowsMicAudioPath,
	setWindowsNativeCaptureActive,
	setWindowsOrphanedMicAudioPath,
	setWindowsPendingVideoPath,
	setWindowsSystemAudioPath,
	windowsCaptureProcess,
} from "./state";

export { cleanupAllExportStreams } from "./export/exportStream";
export { cleanupNativeVideoExportSessions } from "./export/native-video";

/** Returns the currently selected source ID for setDisplayMediaRequestHandler */
export function getSelectedSourceId(): string | null {
	return (selectedSource?.id as string | null) ?? null;
}

export function killWindowsCaptureProcess() {
	if (windowsCaptureProcess) {
		try {
			windowsCaptureProcess.kill();
		} catch {
			/* ignore */
		}
		setWindowsCaptureProcess(null);
		setWindowsCaptureTargetPath(null);
		setWindowsNativeCaptureActive(false);
		setNativeScreenRecordingActive(false);
		setWindowsCaptureStopRequested(false);
		setWindowsCapturePaused(false);
		setWindowsSystemAudioPath(null);
		setWindowsMicAudioPath(null);
		setWindowsOrphanedMicAudioPath(null);
		setWindowsPendingVideoPath(null);
	}
}

export function registerIpcHandlers(
	createEditorWindow: () => void,
	createSourceSelectorWindow: () => BrowserWindow,
	_getMainWindow: () => BrowserWindow | null,
	getSourceSelectorWindow: () => BrowserWindow | null,
	onRecordingStateChange?: (recording: boolean, sourceName: string) => void,
) {
	registerSourceHandlers({
		createEditorWindow,
		createSourceSelectorWindow,
		getSourceSelectorWindow,
	});
	registerRecordingHandlers(onRecordingStateChange);
	registerClipboardHandlers();
	registerScreenshotHandlers();
	registerScreenshotSettingsHandlers();
	registerScreenshotLibraryHandlers();
	registerPermissionHandlers();
	registerPreviewProxyHandlers();
	registerAnnouncementHandlers();
	registerAssetHandlers();
	registerSystemWallpaperHandlers();
	registerExportHandlers();
	registerCaptionHandlers();
	registerProjectHandlers();
	registerSettingsHandlers();
	registerStartupHandlers();
	registerKeycastHandlers();
}
