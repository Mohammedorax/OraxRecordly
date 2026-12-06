import { type DiskSpaceVerdict, evaluateDiskSpace } from "./diskSpace";

/**
 * Asks the main process for free space before an operation that writes a large
 * file, and reports what the caller should do about it.
 *
 * A missing bridge, an unsupported volume
 * or a failed call all come back as `"ok"`, because refusing to record on a
 * failed measurement would be worse than the failure it guards against.
 */
export async function checkCaptureDiskSpace(
	targetPath?: string,
	targetKind?: "export-temp" | "output-file",
): Promise<{
	verdict: DiskSpaceVerdict;
	availableBytes: number | null;
	path?: string;
	workingFolderUnavailable?: boolean;
}> {
	try {
		const result = await window.electronAPI?.getAvailableDiskSpace?.(targetPath, targetKind);
		if (targetKind === "export-temp" && result?.workingFolderUnavailable) {
			return {
				verdict: "insufficient",
				availableBytes: null,
				path: result.path,
				workingFolderUnavailable: true,
			};
		}
		if (!result?.success || typeof result.availableBytes !== "number") {
			return { verdict: "ok", availableBytes: null };
		}

		return {
			verdict: evaluateDiskSpace(result.availableBytes),
			availableBytes: result.availableBytes,
			path: result.path,
		};
	} catch {
		return { verdict: "ok", availableBytes: null };
	}
}
