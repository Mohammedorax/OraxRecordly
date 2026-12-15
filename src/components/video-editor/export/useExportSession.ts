import { useCallback, useRef, useState } from "react";
import type { ExportProgress, ExportSettings } from "@/lib/exporter";
import { resolveSavingExportProgress } from "../exportProgressState";
import type { PendingExportSave } from "./exportPersistence";
import { updateProjectQueue } from "./exportQueue";

export type CancelableExporter = { cancel(): void };

export function useExportSession(projectPath: string | null = null, source: string | null = null) {
	const [isExporting, setIsExporting] = useState(false);
	const scope = JSON.stringify([projectPath, source]);
	const [queues, setQueues] = useState<ReadonlyMap<string, ExportSettings[]>>(() => new Map());
	const queue = queues.get(scope) ?? [];
	const setQueue = useCallback(
		(change: Parameters<typeof updateProjectQueue>[2]) => {
			setQueues((current) => updateProjectQueue(current, scope, change));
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
