import type { IpcMainInvokeEvent, WebContents } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import { openProjectWithRecoveryDialog, setProjectDialogLanguage } from "./recoveryDialog";
import { promptToRelinkProjectRecording } from "./relinkRecording";

const mocks = vi.hoisted(() => ({
	showMessageBox: vi.fn(),
	showOpenDialog: vi.fn(),
	systemLanguage: vi.fn(),
	metadata: vi.fn(),
	relink: vi.fn(),
	modified: new Date("2025-08-03T12:00:00Z"),
}));

vi.mock("electron", () => ({
	app: { getLocale: mocks.systemLanguage },
	BrowserWindow: { fromWebContents: () => null },
	dialog: { showMessageBox: mocks.showMessageBox, showOpenDialog: mocks.showOpenDialog },
}));
vi.mock("../utils", () => ({
	normalizePath: (value: string) => value,
	normalizeVideoSourcePath: (value: string) => value,
}));
vi.mock("../ffmpeg/binary", () => ({ getFfmpegBinaryPath: () => "ffmpeg" }));
vi.mock("../ffmpeg/metadata", () => ({ probeNativeVideoMetadata: mocks.metadata }));
vi.mock("./manager", () => ({
	openProjectWithBackupRecovery: (
		_: string,
		confirm: (name: string, selected: boolean, date: Date) => Promise<boolean>,
		selected: boolean,
	) => confirm("مشروع 1.recordly", selected, mocks.modified),
	hasProjectFileExtension: () => true,
	isTrustedProjectPath: () => true,
	readMissingProjectRecording: async () => ({
		videoPath: "/clips/old.mp4",
		editor: { clipRegions: [{ startMs: 0, endMs: 3000, sourceStartMs: 0, speed: 1 }] },
	}),
	relinkProjectRecording: mocks.relink,
}));

const windowSender = () => ({ isDestroyed: () => false }) as WebContents;

beforeEach(() => {
	vi.resetAllMocks();
	mocks.systemLanguage.mockReturnValue("en-US");
	mocks.showMessageBox.mockResolvedValue({ response: 0 });
	mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ["/clips/جديد.mp4"] });
});

it("isolates recovery language per window and honors subsequent language changes", async () => {
	const arabic = windowSender();
	const english = windowSender();
	setProjectDialogLanguage(english, "en");
	const recover = (sender: WebContents) =>
		openProjectWithRecoveryDialog({ sender } as IpcMainInvokeEvent, "file.recordly");
	await recover(arabic);
	const [first] = mocks.showMessageBox.mock.calls[0];
	expect(first.buttons).toEqual(["إلغاء", "استعادة كمشروع جديد"]);
	expect(first.detail).toContain(mocks.modified.toLocaleString("ar"));
	expect(first.message).toContain("\u2068مشروع 1.recordly\u2069");
	mocks.systemLanguage.mockReturnValue("ar-SA");
	await recover(english);
	const [second] = mocks.showMessageBox.mock.calls[1];
	expect(second.buttons).toEqual(["Cancel", "Recover as new project"]);
	expect(second.detail).toContain(mocks.modified.toLocaleString("en"));
	setProjectDialogLanguage(english, "ar");
	await recover(english);
	expect(mocks.showMessageBox.mock.calls[2][0].buttons).toEqual(first.buttons);
	expect(mocks.systemLanguage).not.toHaveBeenCalled();
});

it.each([
	"ar",
	"en",
] as const)("uses %s throughout the picker and short-clip warning", async (locale) => {
	const sender = windowSender();
	const arabic = locale === "ar";
	setProjectDialogLanguage(sender, locale);
	mocks.systemLanguage.mockReturnValue(arabic ? "en-US" : "ar-SA");
	mocks.metadata.mockResolvedValue({ duration: 1.25, width: 1280, height: 720, frameRate: 30 });
	const cancel = arabic ? "إلغاء" : "Cancel";
	const result = await promptToRelinkProjectRecording(sender, "/dir/demo.recordly", {
		title: "Title",
		message: "Message",
		locate: "Locate",
		cancel,
	});
	expect(mocks.showOpenDialog.mock.calls[0][0].filters[0].name).toBe(
		arabic ? "ملفات الفيديو" : "Video Files",
	);
	const [confirm] = mocks.showMessageBox.mock.calls[1];
	expect(confirm.buttons).toEqual([cancel, arabic ? "ربط التسجيل" : "Link recording"]);
	expect(confirm.message).toContain(arabic ? "أقصر" : "shorter");
	expect(confirm.defaultId).toBe(0);
	expect(confirm.detail).toContain("\u2066/clips/جديد.mp4\u2069");
	expect(confirm.detail).toContain("1280 × 720");
	expect(confirm.detail).toContain(arabic ? "ثانية" : "1.25 s");
	expect(result.canceled).toBe(true);
	expect(mocks.relink).not.toHaveBeenCalled();
	expect(mocks.systemLanguage).not.toHaveBeenCalled();
});
