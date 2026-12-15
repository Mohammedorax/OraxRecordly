import { Button, Separator, Tooltip } from "@heroui/react";
import { useEffect, useState } from "react";
import { AudioLevelMeter } from "@/components/ui/audio-level-meter";
import {
	House,
	MicrophoneIcon,
	MicrophoneSlashIcon,
	MinusIcon,
	PauseIcon,
	PlayIcon,
	XIcon,
} from "@/components/ui/icons";
import { useScopedT } from "@/contexts/I18nContext";
import { useAudioLevelMeter } from "@/hooks/useAudioLevelMeter";
import styles from "./LaunchWindow.module.css";
import { ScreenshotButton } from "./ScreenshotButton";

/** Half period of the recording dot's pulse, as in the previous 1.2s CSS blink. */
const REC_DOT_BLINK_INTERVAL_MS = 500;

function LiveLevel({
	track,
	paused,
	label,
}: {
	track: MediaStreamTrack;
	paused: boolean;
	label: string;
}) {
	const [hidden, setHidden] = useState(() => document.hidden);
	useEffect(() => {
		const sync = () => setHidden(document.hidden);
		document.addEventListener("visibilitychange", sync);
		return () => document.removeEventListener("visibilitychange", sync);
	}, []);
	const { level } = useAudioLevelMeter({ track, enabled: !paused && !hidden });
	return (
		<div title={label}>
			<AudioLevelMeter label={label} level={level} className="w-full" />
		</div>
	);
}

interface RecordingControlsProps {
	onHome: () => void;
	paused: boolean;
	microphoneEnabled: boolean;
	elapsed: number;
	recordingHint?: string;
	microphoneMeterTrack?: MediaStreamTrack | null;
	systemMeterTrack?: MediaStreamTrack | null;
	onPauseResume: () => void;
	onStopRecording: () => void;
	onHideHud: () => void;
	onCancelRecording: () => void;
	formatTime: (seconds: number) => string;
	/** True while a recording source exists, which adds the source capture mode. */
	sourceAvailable?: boolean;
}
export function RecordingControls({
	onHome,
	paused,
	microphoneEnabled,
	elapsed,
	recordingHint,
	microphoneMeterTrack,
	systemMeterTrack,
	onPauseResume,
	onStopRecording,
	onHideHud,
	onCancelRecording,
	formatTime,
	sourceAvailable = false,
}: RecordingControlsProps) {
	const t = useScopedT("launch");
	const actionClass = `size-9 min-w-9 rounded-full ${styles.electronNoDrag}`;
	// State-driven pulse: see `.recDotBlink` for why this is not a CSS animation.
	const [recDotDim, setRecDotDim] = useState(false);
	useEffect(() => {
		if (paused) return;
		const timer = window.setInterval(
			() => setRecDotDim((dim) => !dim),
			REC_DOT_BLINK_INTERVAL_MS,
		);
		return () => window.clearInterval(timer);
	}, [paused]);
	return (
		<div
			role="group"
			aria-label={t("recording.controls", "Recording controls")}
			className="flex items-center gap-2"
		>
			<Button
				isIconOnly
				variant="ghost"
				className={actionClass}
				aria-label={t("recording.home")}
				onPress={onHome}
			>
				<House weight="fill" className="size-4" />
			</Button>
			<div
				className="flex items-center gap-3 px-2"
				role="status"
				title={recordingHint || undefined}
				aria-description={recordingHint || undefined}
				aria-label={paused ? t("recording.paused") : t("recording.rec")}
			>
				<span
					className={`size-2 rounded-full ${paused ? "bg-warning" : `bg-danger ${recDotDim ? styles.recDotBlink : ""}`}`}
				/>
				<span className="min-w-14 text-sm font-medium tabular-nums text-foreground">
					{formatTime(elapsed)}
				</span>
				{paused && (
					<span className="text-xs text-muted-foreground">{t("recording.paused")}</span>
				)}
			</div>
			<Tooltip>
				<Button
					isIconOnly
					variant="ghost"
					isDisabled
					className={actionClass}
					aria-label={
						microphoneEnabled
							? t("recording.microphoneOn", "Microphone on")
							: t("recording.microphoneOff", "Microphone off")
					}
				>
					{microphoneEnabled ? (
						<MicrophoneIcon weight="fill" className="size-4" />
					) : (
						<MicrophoneSlashIcon className="size-4" />
					)}
				</Button>
				<Tooltip.Content>{t("recording.micToggleDisabledTip")}</Tooltip.Content>
			</Tooltip>
			{(microphoneMeterTrack || systemMeterTrack) && (
				<div className="flex w-12 shrink-0 flex-col gap-1">
					{microphoneMeterTrack && (
						<LiveLevel
							paused={paused}
							track={microphoneMeterTrack}
							label={t("recording.microphoneLevel", "Microphone level")}
						/>
					)}
					{systemMeterTrack && (
						<LiveLevel
							paused={paused}
							track={systemMeterTrack}
							label={t("recording.systemLevel", "System audio level")}
						/>
					)}
				</div>
			)}
			<Separator orientation="vertical" className="mx-1 h-5 self-center" />
			<Tooltip>
				<Button
					isIconOnly
					variant="ghost"
					className={actionClass}
					onPress={onPauseResume}
					aria-label={paused ? t("recording.resume") : t("recording.pause")}
				>
					{paused ? (
						<PlayIcon weight="fill" className="size-4" />
					) : (
						<PauseIcon weight="fill" className="size-4" />
					)}
				</Button>
				<Tooltip.Content>
					{paused ? t("recording.resume") : t("recording.pause")}
				</Tooltip.Content>
			</Tooltip>
			<Tooltip>
				<ScreenshotButton
					className={actionClass}
					iconSize="default"
					iconClassName="size-4"
					showTitle={false}
					sourceAvailable={sourceAvailable}
				/>
				<Tooltip.Content>{t("screenshot.capture")}</Tooltip.Content>
			</Tooltip>
			<Tooltip>
				<Button
					isIconOnly
					variant="danger"
					className={actionClass}
					onPress={onStopRecording}
					aria-label={t("recording.stop")}
				>
					<span className="size-3 rounded-[3px] bg-current" />
				</Button>
				<Tooltip.Content>{t("recording.stop")}</Tooltip.Content>
			</Tooltip>
			<Tooltip>
				<Button
					isIconOnly
					variant="ghost"
					className={actionClass}
					onPress={onHideHud}
					aria-label={t("recording.hideHud")}
				>
					<MinusIcon className="size-4" />
				</Button>
				<Tooltip.Content>{t("recording.hideHud")}</Tooltip.Content>
			</Tooltip>
			<Tooltip>
				<Button
					isIconOnly
					variant="ghost"
					className={actionClass}
					onPress={onCancelRecording}
					aria-label={t("recording.cancel")}
				>
					<XIcon className="size-4" />
				</Button>
				<Tooltip.Content>{t("recording.cancel")}</Tooltip.Content>
			</Tooltip>
		</div>
	);
}
