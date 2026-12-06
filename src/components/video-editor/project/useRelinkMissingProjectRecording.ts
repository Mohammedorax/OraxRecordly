import { useCallback } from "react";
import { toast } from "@/components/ui/toast";
import { useScopedT } from "@/contexts/I18nContext";

export function useRelinkMissingProjectRecording() {
	const t = useScopedT("editor");
	const common = useScopedT("common");
	return useCallback(
		async (projectPath: string) => {
			const result = await window.electronAPI.relinkProjectRecording(projectPath, {
				title: t("project.recordingMissingTitle", "Recording not found"),
				message: t(
					"project.mediaMissing",
					"Locate the original recording to update this project and open it with its saved edits.",
				),
				locate: t("project.locateRecording", "Locate recording"),
				cancel: common("actions.cancel", "Cancel"),
			});
			if (!result.success && !result.canceled) {
				toast.error(t("project.relinkFailed", "Could not relink the recording"), {
					description: result.message,
				});
			}
			return result;
		},
		[common, t],
	);
}
