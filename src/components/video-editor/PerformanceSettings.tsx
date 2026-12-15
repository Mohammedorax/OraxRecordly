import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ChoiceGroup, ChoiceItem } from "@/components/ui/choice-group";
import { Switch } from "@/components/ui/switch";
import { useScopedT } from "@/contexts/I18nContext";
import { saveAppSetting } from "@/lib/appSettings";
import {
	previewQualities,
	updatePerformancePreferences,
	usePerformancePreferences,
} from "@/lib/performancePreferences";
import { durations, loadRecordingLimits, recordingLimitsKey, sizes } from "@/lib/recordingLimits";
import { SettingsRow } from "./SettingsRow";

export function PerformanceSettings() {
	const t = useScopedT("settings");
	const preferences = usePerformancePreferences();
	const [limits, setLimits] = useState(loadRecordingLimits);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [snapshot, setSnapshot] =
		useState<Awaited<ReturnType<Window["electronAPI"]["getPerformanceSnapshot"]>>>();
	function save(patch: Partial<typeof preferences>) {
		setError(
			updatePerformancePreferences(patch)
				? ""
				: t("performance.saveError", "Unable to save your preferences."),
		);
	}
	const measure = async () => {
		setBusy(true);
		setSnapshot(undefined);
		setError("");
		try {
			// Electron reports CPU as a delta from the previous sample.
			await window.electronAPI.getPerformanceSnapshot();
			await new Promise((resolve) => setTimeout(resolve, 1000));
			setSnapshot(await window.electronAPI.getPerformanceSnapshot());
		} catch {
			setError(t("performance.measureError", "Unable to read performance data."));
		} finally {
			setBusy(false);
		}
	};
	const label = t("performance.quality", "Preview quality");
	return (
		<>
			<SettingsRow
				title={label}
				description={t(
					"performance.hint",
					"Auto adjusts playback and restores clarity when paused. Recording and export quality are unchanged.",
				)}
				stacked
			>
				<ChoiceGroup
					aria-label={label}
					value={preferences.previewQuality}
					onValueChange={(v) => {
						const previewQuality = previewQualities.find((q) => q === v);
						if (previewQuality) save({ previewQuality });
					}}
				>
					{previewQualities.map((q) => (
						<ChoiceItem key={q} value={q}>
							{t(`performance.${q}`, q)}
						</ChoiceItem>
					))}
				</ChoiceGroup>
			</SettingsRow>
			{(["previewProxy", "limitBackground", "reduceMotion"] as const).map((key) => {
				const title = t(`performance.${key}`, key);
				return (
					<SettingsRow
						key={key}
						title={title}
						description={
							key === "previewProxy"
								? t(
										"performance.previewProxyHint",
										"Uses temporary disk space. Export uses the original.",
									)
								: undefined
						}
					>
						<Switch
							aria-label={title}
							checked={preferences[key]}
							onCheckedChange={(value) => save({ [key]: value })}
						/>
					</SettingsRow>
				);
			})}
			{typeof window !== "undefined" &&
				typeof window.electronAPI?.getPerformanceSnapshot === "function" && (
					<SettingsRow
						title={t("performance.snapshot", "App resource usage")}
						description={t(
							"performance.privacy",
							"One local sample of all app processes. No data is sent.",
						)}
						stacked
					>
						<Button disabled={busy} onClick={measure}>
							{busy
								? t("performance.measuring", "Measuring…")
								: t("performance.measure", "Measure now")}
						</Button>
						<div
							role="status"
							className="mt-2 flex flex-wrap gap-3 text-sm tabular-nums"
						>
							{snapshot && (
								<>
									<span>
										{t("performance.memory", "Memory")}{" "}
										<bdi>{snapshot.memoryMiB} MiB</bdi>
									</span>
									<span>
										{t("performance.cpu", "CPU")}{" "}
										<bdi>{snapshot.cpuPercent}%</bdi>
									</span>
									<span>
										{t("performance.processes", "Processes")}{" "}
										{snapshot.processCount}
									</span>
								</>
							)}
						</div>
					</SettingsRow>
				)}
			{(["minutes", "mebibytes", "splitMinutes"] as const).map((key) => {
				const title = t(`performance.${key}`, key);
				return (
					<SettingsRow
						key={key}
						title={title}
						description={t(`performance.${key}Hint`, "")}
					>
						<select
							aria-label={title}
							className="shrink-0 rounded-lg border border-divider bg-background px-2 py-1 text-sm text-foreground"
							value={limits[key]}
							onChange={(event) => {
								const next = { ...limits, [key]: Number(event.target.value) };
								if (saveAppSetting(recordingLimitsKey, next)) {
									setLimits(next);
									setError("");
								} else
									setError(
										t(
											"performance.saveError",
											"Unable to save your preferences.",
										),
									);
							}}
						>
							{(key !== "mebibytes" ? durations : sizes).map((value) => (
								<option key={value} value={value}>
									{value
										? `${value} ${key !== "mebibytes" ? t("performance.minuteUnit", "min") : "MiB"}`
										: t("performance.unlimited", "Off")}
								</option>
							))}
						</select>
					</SettingsRow>
				);
			})}
			{error && (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			)}
		</>
	);
}
