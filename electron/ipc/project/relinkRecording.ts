import path from "node:path";
import { BrowserWindow, dialog, type WebContents } from "electron";
import { type ClipRegion, getClipSourceEndMs } from "../../../src/components/video-editor/types";
import { getFfmpegBinaryPath } from "../ffmpeg/binary";
import { probeNativeVideoMetadata } from "../ffmpeg/metadata";
import { normalizePath, normalizeVideoSourcePath } from "../utils";
import {
	hasProjectFileExtension,
	isTrustedProjectPath,
	listProjectLibraryEntries,
	readMissingProjectRecording,
	relinkProjectRecording,
} from "./manager";
import { rememberOpenedProject } from "./projectRevision";
import { projectDialogLanguage } from "./recoveryDialog";

export type RecordingRelinkLabels = {
	title: string;
	message: string;
	locate: string;
	cancel: string;
};

const pickedProjects = new WeakMap<WebContents, string>();
const openRelinks = new WeakSet<WebContents>();

export function rememberProjectPickedForRelink(sender: WebContents, projectPath: string) {
	pickedProjects.set(sender, normalizePath(projectPath));
}

export async function promptToRelinkProjectRecording(
	sender: WebContents,
	projectPath: string,
	labels: RecordingRelinkLabels,
) {
	if (openRelinks.has(sender)) return { success: false, canceled: true };
	openRelinks.add(sender);
	try {
		const normalizedPath = normalizePath(projectPath);
		const explicitlyPicked = pickedProjects.get(sender) === normalizedPath;
		if (
			!explicitlyPicked &&
			(!hasProjectFileExtension(normalizedPath) ||
				(!isTrustedProjectPath(normalizedPath) &&
					!(await listProjectLibraryEntries()).entries.some(
						(entry) => entry.path === normalizedPath,
					)))
		) {
			throw new Error("Choose a project from the library or the file picker");
		}

		const project = await readMissingProjectRecording(normalizedPath);
		const originalPath = normalizeVideoSourcePath(project.videoPath) ?? project.videoPath;
		const owner = BrowserWindow.fromWebContents(sender);
		const language = projectDialogLanguage(sender);
		const arabic = language === "ar";
		const message: Electron.MessageBoxOptions = {
			type: "warning",
			title: labels.title,
			message: labels.message,
			detail: `\u2068${path.basename(normalizedPath)}\u2069\n\u2066${originalPath}\u2069`,
			buttons: [labels.locate, labels.cancel],
			defaultId: 0,
			cancelId: 1,
			noLink: true,
		};
		const answer = await (owner
			? dialog.showMessageBox(owner, message)
			: dialog.showMessageBox(message));
		if (answer.response !== 0 || sender.isDestroyed())
			return { success: false, canceled: true };

		const picker: Electron.OpenDialogOptions = {
			title: labels.locate,
			defaultPath: originalPath,
			filters: [
				{
					name: arabic ? "ملفات الفيديو" : "Video Files",
					extensions: ["webm", "mp4", "mov", "avi", "mkv"],
				},
			],
			properties: ["openFile"],
		};
		const selection = await (owner
			? dialog.showOpenDialog(owner, picker)
			: dialog.showOpenDialog(picker));
		if (selection.canceled || selection.filePaths.length === 0 || sender.isDestroyed()) {
			return { success: false, canceled: true };
		}

		const metadata = await probeNativeVideoMetadata(
			getFfmpegBinaryPath(),
			selection.filePaths[0],
		);
		const clips = (project.editor as { clipRegions?: ClipRegion[] })?.clipRegions;
		const tooShort =
			Array.isArray(clips) &&
			clips.some(
				(clip) =>
					clip &&
					getClipSourceEndMs(clip) >
						metadata.duration * 1000 + 1000 / (metadata.frameRate || 24),
			);
		const seconds = metadata.duration.toLocaleString(language, {
			minimumFractionDigits: 2,
			maximumFractionDigits: 2,
			useGrouping: false,
		});
		const dimensions = `\u2066${metadata.width} × ${metadata.height}\u2069`;
		const confirm: Electron.MessageBoxOptions = {
			type: tooShort ? "warning" : "question",
			title: labels.title,
			message: tooShort
				? arabic
					? "التسجيل أقصر من الجزء المستخدم في المشروع. هل تريد ربطه؟"
					: "This recording is shorter than the edited range. Link it anyway?"
				: arabic
					? "ربط هذا التسجيل بالمشروع؟"
					: "Link this recording to the project?",
			detail: `\u2066${selection.filePaths[0]}\u2069\n${dimensions} · ${seconds} ${arabic ? "ثانية" : "s"}`,
			buttons: [labels.cancel, arabic ? "ربط التسجيل" : "Link recording"],
			cancelId: 0,
			defaultId: tooShort ? 0 : 1,
			noLink: true,
		};
		if (sender.isDestroyed()) return { success: false, canceled: true };
		const confirmation = await (owner
			? dialog.showMessageBox(owner, confirm)
			: dialog.showMessageBox(confirm));
		if (confirmation.response !== 1 || sender.isDestroyed())
			return { success: false, canceled: true };
		const result = await relinkProjectRecording(
			normalizedPath,
			project.videoPath,
			selection.filePaths[0],
		);
		rememberOpenedProject(sender, result);
		return result;
	} finally {
		openRelinks.delete(sender);
	}
}
