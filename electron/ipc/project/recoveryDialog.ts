import {
	app,
	BrowserWindow,
	dialog,
	type IpcMainInvokeEvent,
	type MessageBoxOptions,
} from "electron";
import { normalizeUiLanguage } from "../../trayMenu";
import { openProjectWithBackupRecovery } from "./manager";

export function openProjectWithRecoveryDialog(
	event: IpcMainInvokeEvent,
	filePath: string,
	allowExplicitBackup = false,
) {
	return openProjectWithBackupRecovery(
		filePath,
		async (projectName, selectedBackup, modified) => {
			const arabic = normalizeUiLanguage(app.getLocale()) === "ar";
			const options: MessageBoxOptions = {
				type: "warning",
				title: arabic ? "استعادة مشروع Recordly" : "Recover Recordly project",
				message: selectedBackup
					? arabic
						? `هل تريد استعادة الإصدار السابق من «${projectName}»؟`
						: `Recover the previous version of “${projectName}”?`
					: arabic
						? `تعذّر فتح «${projectName}». هل تريد استعادة الإصدار السابق؟`
						: `Could not open “${projectName}”. Recover the previous version?`,
				detail:
					modified.toLocaleString(app.getLocale()) +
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
}
