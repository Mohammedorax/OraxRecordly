import { useCallback, useRef, useState } from "react";
import { loadAppSetting, saveAppSetting } from "@/lib/appSettings";
import type { ExportProgress } from "@/lib/exporter";
import { resolveSavingExportProgress } from "../exportProgressState";
import type { PendingExportSave } from "./exportPersistence";
import {
	EXPORT_QUEUE_KEY,
	restoreProjectQueues,
	savedQueueId,
	serializeProjectQueues,
	updateProjectQueue,
} from "./exportQueue";

export type CancelableExporter = { cancel(): void };

export function useExportSession(
	projectPath: string | null = null,
	source: string | null = null,
	projectId?: string | null,
) {
	const [isExporting, setIsExporting] = useState(false);
	const scope = savedQueueId(projectId) ?? JSON.stringify([projectPath, source]);
	const [queues, setQueues] = useState(() =>
		restoreProjectQueues(loadAppSetting(EXPORT_QUEUE_KEY)),
	);
	const latestQueues = useRef(queues);
	const [queueStorageError, setQueueStorageError] = useState(false);
	const pendingQueueCompletion = useRef<(() => void) | null>(null);
	const queue = queues.get(scope) ?? [];
	const setQueue = useCallback(
		(change: Parameters<typeof updateProjectQueue>[2]) => {
			const next = updateProjectQueue(latestQueues.current, scope, change);
			if (next === latestQueues.current) return;
			latestQueues.current = next;
			setQueues(next);
			// Persist in the user action, not a React state updater or render.
			if (savedQueueId(scope)) {
				setQueueStorageError(
					!saveAppSetting(EXPORT_QUEUE_KEY, serializeProjectQueues(next)),
				);
			}
		},
		[scope],
	);
	const runningQueue = useRef(false);
	const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
	const [exportError, setExportError] = useState<string | null>(null);
	const [showExportDropdown, setShowExportDropdown] = useState(false);
	const [exportedFilePath, setExportedFilePath] = useState<string>();
	/**
	 * A plain-text summary of the last export (where the time went, which encoder
	 * ran). Kept so the user can paste it into a message instead of describing what
	 * felt slow.
	 */
	const [lastExportReport, setLastExportReport] = useState<string | null>(null);
	const [hasPendingExportSave, setHasPendingExportSave] = useState(false);
	const exporterRef = useRef<CancelableExporter | null>(null);
	const exportRunActiveRef = useRef(false);
	const exportRunIdRef = useRef(0);
	const cancelledExportRunIdRef = useRef<number | null>(null);
	const pendingExportSaveRef = useRef<PendingExportSave | null>(null);

	const discardPendingExport = useCallback(() => {
		if (exportRunActiveRef.current || !pendingExportSaveRef.current) return;
		const pendingSave = pendingExportSaveRef.current;
		pendingExportSaveRef.current = null;
		pendingQueueCompletion.current?.();
		pendingQueueCompletion.current = null;
		setHasPendingExportSave(false);
		setExportError(null);
		setExportProgress(null);
		if (pendingSave?.tempFilePath && typeof window !== "undefined") {
			void window.electronAPI
				.discardExportedTemp?.(pendingSave.tempFilePath)
				?.catch(() => undefined);
		}
	}, []);

	const markExportAsSaving = useCallback(() => {
		setExportProgress(resolveSavingExportProgress);
	}, []);

	return {
		queue,
		queueStorageError,
		queueHasSavedId: Boolean(savedQueueId(scope)),
		pendingQueueCompletion,
		setQueue,
		runningQueue,
		isExporting,
		setIsExporting,
		exportProgress,
		setExportProgress,
		exportError,
		setExportError,
		showExportDropdown,
		setShowExportDropdown,
		exportedFilePath,
		setExportedFilePath,
		lastExportReport,
		setLastExportReport,
		hasPendingExportSave,
		setHasPendingExportSave,
		exporterRef,
		exportRunActiveRef,
		exportRunIdRef,
		cancelledExportRunIdRef,
		pendingExportSaveRef,
		discardPendingExport,
		markExportAsSaving,
	};
}
