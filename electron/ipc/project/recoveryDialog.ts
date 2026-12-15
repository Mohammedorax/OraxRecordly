import {
	BrowserWindow,
	dialog,
	type IpcMainInvokeEvent,
	type MessageBoxOptions,
	type WebContents,
} from "electron";
import { DEFAULT_STARTUP_LOCALE } from "../../../src/i18n/config";
import { normalizeUiLanguage, type SupportedUiLanguage } from "../../trayMenu";
import { openProjectWithBackupRecovery } from "./manager";
import { rememberOpenedProject } from "./projectRevision";

// An editor and a newly opened HUD can report their languages in either order.
const languages = new WeakMap<WebContents, SupportedUiLanguage>();

export function setProjectDialogLanguage(sender: WebContents, language: unknown) {
	languages.set(sender, normalizeUiLanguage(language));
}

export function projectDialogLanguage(sender: WebContents) {
	return languages.get(sender) ?? DEFAULT_STARTUP_LOCALE;
}

export async function openProjectWithRecoveryDialog(
	event: IpcMainInvokeEvent,
	filePath: string,
	allowExplicitBackup = false,
) {
	const result = await openProjectWithBackupRecovery(
		filePath,
		async (projectName, selectedBackup, modified) => {
			const language = projectDialogLanguage(event.sender);
			const arabic = language === "ar";
			// Isolate mixed-direction filenames from the surrounding punctuation.
			const name = `\u2068${projectName}\u2069`;
			const options: MessageBoxOptions = {
				type: "warning",
				title: arabic ? "استعادة مشروع Recordly" : "Recover Recordly project",
				message: selectedBackup
					? arabic
						? `هل تريد استعادة الإصدار السابق من «${name}»؟`
						: `Recover the previous version of “${name}”?`
					: arabic
						? `تعذّر فتح «${name}». هل تريد استعادة الإصدار السابق؟`
						: `Could not open “${name}”. Recover the previous version?`,
				detail:
					modified.toLocaleString(language) +
					"\n" +
					(arabic
						? "سيُفتح الإصدار السابق كمشروع جديد في المكتبة، مع الاحتفاظ بالملف الأصلي والنسخة الاحتياطية."
						: "The previous version will open as a new project in your library. The original and its backup will be preserved."),
				buttons: arabic
					? ["إلغاء", "استعادة كمشروع جديد"]
					: ["Cancel", "Recover as new project"],
				cancelId: 0,
				defaultId: 0,
				noLink: true,
			};
			if (event.sender.isDestroyed()) return false;
			const owner = BrowserWindow.fromWebContents(event.sender);
			const { response } = await (owner
				? dialog.showMessageBox(owner, options)
				: dialog.showMessageBox(options));
			return response === 1 && !event.sender.isDestroyed();
		},
		allowExplicitBackup,
	);
	rememberOpenedProject(event.sender, result);
	return result;
}
