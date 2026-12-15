import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { app, BrowserWindow, dialog, nativeImage } from "electron";
import { DEFAULT_STARTUP_LOCALE } from "../../../src/i18n/config";
import { formatBytesForMessage } from "../../../src/lib/diskSpace";
import { HIDDEN_WINDOW_OPTIONS } from "../../childProcess";
import { getFfmpegBinaryPath } from "../ffmpeg/binary";
import { projectDialogLanguage } from "../project/recoveryDialog";
import type { RecoveryChoice, RecoveryIssue } from "./browserCapture";
import { parseFfmpegDurationSeconds } from "./diagnostics";

const run = promisify(execFile);

// Use the same restricted demuxer as the recovery pass. Never launch the
// original .part in a system application or hand its path to the renderer.
async function inspect(issue: RecoveryIssue) {
	const { stdout, stderr } = await run(
		getFfmpegBinaryPath(),
		[
			"-nostdin",
			"-hide_banner",
			"-protocol_whitelist",
			"file,pipe",
			"-f",
			issue.name.endsWith(".mp4") ? "mov" : "matroska",
			"-i",
			issue.part,
			"-map",
			"0:v:0",
			"-frames:v",
			"1",
			"-vf",
			"scale=192:-2",
			"-f",
			"image2pipe",
			"-c:v",
			"png",
			"pipe:1",
		],
		{ ...HIDDEN_WINDOW_OPTIONS, encoding: "buffer", maxBuffer: 1024 * 1024, timeout: 8000 },
	);
	const log = stderr.toString();
	const image = nativeImage.createFromBuffer(stdout);
	return {
		icon: image.isEmpty() ? undefined : image,
		duration: parseFfmpegDurationSeconds(log),
		audio: /Stream #.*Audio:/i.test(log),
	};
}

export async function reviewInterruptedCapture(issue: RecoveryIssue): Promise<RecoveryChoice> {
	await app.whenReady();
	const preview = await inspect(issue).catch(() => null);
	const owner =
		BrowserWindow.getFocusedWindow() ??
		BrowserWindow.getAllWindows().find((w) => w.isVisible());
	const language = owner ? projectDialogLanguage(owner.webContents) : DEFAULT_STARTUP_LOCALE;
	const ar = language === "ar";
	const reason = {
		space: ar ? "المساحة غير كافية للاستعادة." : "Not enough space to recover this recording.",
		conflict: ar
			? "يوجد تسجيل بالاسم نفسه. لم يُستبدل."
			: "A recording with this name already exists. It was left intact.",
		copy: ar
			? "تعذر حفظ النسخة. اختر اسمًا جديدًا وتحقق من المساحة."
			: "Copy failed. Choose a new name and check free space.",
		invalid: ar ? "لم تكتمل استعادة التسجيل." : "Recovery could not finish.",
	};
	const detail = [
		`\u2068${issue.name}\u2069 · ${formatBytesForMessage(issue.size)} · ${issue.modified.toLocaleString(language)}`,
		preview?.duration ? `${Math.round(preview.duration)} ${ar ? "ثانية" : "seconds"}` : "",
		preview?.icon ? (ar ? "أمكن قراءة إطار فيديو." : "A video frame could be read.") : "",
		preview?.audio ? (ar ? "تم العثور على مسار صوتي." : "An audio track was detected.") : "",
		ar
			? "النسخة تحفظ البيانات الأصلية وقد لا تكون قابلة للتشغيل. يمكن إعادة المحاولة عند التشغيل التالي."
			: "A copy preserves the raw data and may not play. Recovery can retry at next launch.",
	]
		.filter(Boolean)
		.join("\n");
	const { response } = await dialog.showMessageBox({
		title: ar ? "استعادة تسجيل منقطع" : "Recover interrupted recording",
		message: reason[issue.reason],
		detail,
		icon: preview?.icon,
		buttons: ar
			? ["الاحتفاظ لوقت لاحق", "إعادة المحاولة", "حفظ نسخة", "حذف…"]
			: ["Keep for later", "Retry", "Save a copy", "Delete…"],
		defaultId: 0,
		cancelId: 0,
		noLink: true,
	});
	if (response === 1) return "retry";
	if (response === 2) {
		const result = await dialog.showSaveDialog({
			defaultPath: path.join(app.getPath("videos"), `${issue.name}.part`),
			filters: [{ name: ar ? "تسجيل غير مكتمل" : "Partial recording", extensions: ["part"] }],
		});
		if (!result.canceled && result.filePath && result.filePath.endsWith(".part"))
			return { copyTo: result.filePath };
	}
	if (response === 3) {
		const confirmation = await dialog.showMessageBox({
			type: "warning",
			message: ar
				? `حذف «\u2068${issue.name}\u2069» نهائيًا؟`
				: `Permanently delete “${issue.name}”?`,
			buttons: ar ? ["إلغاء", "حذف نهائي"] : ["Cancel", "Delete permanently"],
			defaultId: 0,
			cancelId: 0,
			noLink: true,
		});
		if (confirmation.response === 1) return "discard";
	}
	return "keep";
}
