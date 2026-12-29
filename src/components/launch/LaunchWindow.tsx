import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import {
	ArrowClockwiseIcon,
	CaretUpIcon,
	DotsThreeVerticalIcon,
	House,
	MicrophoneIcon,
	MicrophoneSlashIcon,
	MinusIcon,
	MonitorIcon,
	TimerIcon,
	XIcon,
} from "@/components/ui/icons";
import { Separator } from "@/components/ui/separator";
import { isRegionRecordingSupported } from "@/lib/capture/regionRecordingSupport";
import {
	estimateCaptureSeconds,
	type Limits,
	loadRecordingLimits,
	reachedLimit,
} from "@/lib/recordingLimits";
import { useScopedT } from "../../contexts/I18nContext";
import { useMicrophoneDevices } from "../../hooks/useMicrophoneDevices";
import { useScreenRecorder } from "../../hooks/useScreenRecorder";
import { Button } from "../ui/button";
import { HudInteractionContext } from "./contexts/HudInteractionContext";
import { useHudBarDrag } from "./hooks/useHudBarDrag";
import { useLaunchHudInteractionState } from "./hooks/useLaunchHudInteractionState";
import { useLaunchWindowActions } from "./hooks/useLaunchWindowActions";
import { useLaunchWindowSystemState } from "./hooks/useLaunchWindowSystemState";
import { useRecordingTimer } from "./hooks/useRecordingTimer";
import styles from "./LaunchWindow.module.css";
import { MarqueeText } from "./MarqueeText";
import { CountdownPopover } from "./popovers/CountdownPopover";
import {
	LaunchPopoverCoordinatorProvider,
	useLaunchPopoverCoordinator,
} from "./popovers/LaunchPopoverCoordinator";
import { MicPopover } from "./popovers/MicPopover";
import { SourcePopover } from "./popovers/SourcePopover";
import { RecordingControls } from "./RecordingControls";
import { ScreenshotButton } from "./ScreenshotButton";

export function LaunchWindow() {
	return (
		<LaunchPopoverCoordinatorProvider>
			<LaunchWindowContent />
		</LaunchPopoverCoordinatorProvider>
	);
}

function LaunchWindowContent() {
	const t = useScopedT("launch");
	const { openId, requestOpen } = useLaunchPopoverCoordinator();

	const {
		recording,
		paused,
		finalizing,
		countdownActive,
		toggleRecording,
		stopRecording,
		microphoneMeterTrack,
		systemMeterTrack,
		getCapturedBytes,
		getCaptureDrops,
		getAvailableCaptureBytes,
		pauseRecording,
		resumeRecording,
		cancelRecording,
		microphoneEnabled,
		setMicrophoneEnabled,
		microphoneVoiceProcessing,
		canChangeVoiceProcessing,
		setMicrophoneVoiceProcessing,
		microphoneDeviceId,
		setMicrophoneDeviceId,
		systemAudioEnabled,
		setSystemAudioEnabled,
		countdownDelay,
		setCountdownDelay,
		preparePermissions,
		captureRegion,
		selectCaptureRegion,
		clearCaptureRegion,
	} = useScreenRecorder();

	const { elapsed, formatTime } = useRecordingTimer(recording, paused);
	const activeLimits = useRef<Limits | null>(null);
	const [recordingHint, setRecordingHint] = useState("");
	const limitTriggered = useRef(false);
	useEffect(() => {
		if (!recording) {
			activeLimits.current = null;
			limitTriggered.current = false;
			setRecordingHint("");
			return;
		}
		// The editor and HUD run in different windows. Read the persisted
		// preferences once per take, never change a running session's limits.
		activeLimits.current ??= loadRecordingLimits();
		if (paused || finalizing || limitTriggered.current) return;
		const limits = activeLimits.current;
		const bytes = getCapturedBytes();
		if (elapsed % 5 === 0) {
			const remaining = estimateCaptureSeconds(elapsed, bytes, getAvailableCaptureBytes());
			const drops = getCaptureDrops();
			setRecordingHint(
				[
					bytes === null
						? t("recording.nativeEngine", "Native capture")
						: t("recording.browserEngine", "Browser capture"),
					drops !== null &&
						t("recording.discardedFrames", "Discarded frames: {{count}}", {
							count: drops,
						}),
					limits.minutes &&
						t("recording.limitDuration", "Recording stops at {{time}}", {
							time: formatTime(limits.minutes * 60),
						}),
					limits.mebibytes &&
						bytes !== null &&
						t("recording.limitSize", "Recording stops near {{size}} MiB", {
							size: limits.mebibytes,
						}),
					remaining !== null &&
						t("recording.remaining", "About {{time}} left at the current write rate", {
							time: formatTime(remaining),
						}),
				]
					.filter(Boolean)
					.join(" · "),
			);
		}
		if (reachedLimit(limits, elapsed, bytes)) {
			limitTriggered.current = true;
			stopRecording();
		}
	}, [
		elapsed,
		recording,
		paused,
		finalizing,
		stopRecording,
		getCapturedBytes,
		getCaptureDrops,
		getAvailableCaptureBytes,
		t,
		formatTime,
	]);
	const hudContentRef = useRef<HTMLDivElement>(null);
	const hudBarRef = useRef<HTMLDivElement>(null);

	const { selectedSource, hasSelectedSource, handleSourceSelect, syncSelectedSource } =
		useLaunchWindowActions();

	const { devices, selectedDeviceId, setSelectedDeviceId } = useMicrophoneDevices(
		microphoneEnabled || openId === "mic",
		microphoneDeviceId,
	);

	const { hudOverlayMousePassthroughSupported, platform } =
		useLaunchWindowSystemState(preparePermissions);

	// Linux compositors move the window through the drag region (Wayland forbids
	// programmatic placement); every other platform moves the compact HUD window
	// itself through the hud-overlay-drag IPC channel.
	const useAppRegionHudBarDrag =
		platform === "linux" || hudOverlayMousePassthroughSupported === false;
	const useWindowHudBarDrag = !useAppRegionHudBarDrag;

	useEffect(() => {
		if (!selectedDeviceId) {
			return;
		}

		setMicrophoneDeviceId(selectedDeviceId === "default" ? undefined : selectedDeviceId);
	}, [selectedDeviceId, setMicrophoneDeviceId]);

	const {
		isHudDragging,
		isHudDraggingRef,
		handleHudBarPointerDown,
		handleHudBarPointerMove,
		handleHudBarPointerUp,
	} = useHudBarDrag({
		hudContentRef,
		hudBarRef,
		useWindowDrag: useWindowHudBarDrag,
	});

	const { handleHudMouseEnter, handleHudMouseLeave, beginInteractiveHudAction } =
		useLaunchHudInteractionState({ openId, isHudDraggingRef });

	useEffect(() => {
		let mounted = true;

		void window.electronAPI.getSelectedSource().then((source) => {
			if (mounted) syncSelectedSource(source);
		});

		const cleanup = window.electronAPI.onSelectedSourceChanged((source) => {
			if (mounted) syncSelectedSource(source);
		});

		return () => {
			mounted = false;
			cleanup?.();
		};
	}, [syncSelectedSource]);

	const hudStateTransition = {
		duration: 0.24,
		ease: [0.22, 1, 0.36, 1] as const,
	};

	const openHome = () => {
		localStorage.setItem("recordly.open-dashboard", String(Date.now()));
		void window.electronAPI.showProjectDashboard();
	};
	const homeButton = (
		<Button
			variant="ghost"
			size="icon"
			iconSize="lg"
			aria-label={t("recording.home")}
			title={t("recording.home")}
			onClick={openHome}
		>
			<House weight="fill" className="size-5" />
		</Button>
	);

	const recordingControls = (
		<RecordingControls
			onHome={openHome}
			paused={paused}
			microphoneEnabled={microphoneEnabled}
			elapsed={elapsed}
			recordingHint={recordingHint}
			microphoneMeterTrack={microphoneMeterTrack}
			systemMeterTrack={systemMeterTrack}
			onPauseResume={paused ? resumeRecording : pauseRecording}
			onStopRecording={toggleRecording}
			onHideHud={() => window.electronAPI?.hudOverlayHide?.()}
			onCancelRecording={cancelRecording}
			formatTime={formatTime}
			sourceAvailable={recording || hasSelectedSource || platform === "linux"}
		/>
	);

	const idleControls = (
		<>
			{platform !== "linux" && (
				<>
					<SourcePopover
						selectedSource={selectedSource}
						onSourceSelect={handleSourceSelect}
						onOpen={beginInteractiveHudAction}
						trigger={
							<Button
								variant="ghost"
								size="lg"
								className={` ${styles.electronNoDrag} group gap-2 px-3 min-w-0 max-w-[180px] shrink-0  ${openId === "sources" ? "border-[var(--launch-border-strong)] bg-[var(--launch-hover)]" : ""} `}
								title={selectedSource}
							>
								<MonitorIcon
									weight={openId === "sources" ? "fill" : "regular"}
									size={18}
									className="size-5 shrink-0"
								/>
								<div className="flex-1 min-w-0 overflow-hidden">
									<MarqueeText text={selectedSource} />
								</div>
								<CaretUpIcon
									size={10}
									className={`text-[#6b6b78] ms-0.5 shrink-0 transition-transform duration-200 ${
										openId === "sources" ? "" : "rotate-180"
									}`}
								/>
							</Button>
						}
					/>

					<Separator orientation="vertical" className="mx-[5px] h-6 self-center" />
				</>
			)}

			<MicPopover
				voiceProcessing={
					platform === "linux" && canChangeVoiceProcessing
						? microphoneVoiceProcessing
						: undefined
				}
				onChangeVoiceProcessing={setMicrophoneVoiceProcessing}
				disabled={recording}
				systemAudioEnabled={systemAudioEnabled}
				onToggleSystemAudio={() => setSystemAudioEnabled(!systemAudioEnabled)}
				microphoneEnabled={microphoneEnabled}
				onDisableMicrophone={() => setMicrophoneEnabled(false)}
				devices={devices}
				microphoneDeviceId={microphoneDeviceId}
				selectedDeviceId={selectedDeviceId}
				onSelectDevice={(deviceId) => {
					setMicrophoneEnabled(true);
					setSelectedDeviceId(deviceId);
					setMicrophoneDeviceId(deviceId === "default" ? undefined : deviceId);
				}}
				trigger={
					<Button
						variant="ghost"
						size="icon"
						iconSize="lg"
						title={
							microphoneEnabled
								? t("recording.disableMicrophone")
								: t("recording.enableMicrophone")
						}
						className={microphoneEnabled ? "text-accent" : ""}
					>
						{microphoneEnabled ? (
							<MicrophoneIcon
								weight={microphoneEnabled ? "fill" : "regular"}
								className="size-5"
								size={18}
							/>
						) : (
							<MicrophoneSlashIcon className="size-5" />
						)}
					</Button>
				}
			/>

			<CountdownPopover
				countdownDelay={countdownDelay}
				onSelectDelay={setCountdownDelay}
				trigger={
					<Button
						variant="ghost"
						size="icon"
						iconSize="lg"
						title={t("recording.countdownDelay")}
						className={countdownDelay > 0 ? "text-accent" : ""}
					>
						<TimerIcon
							weight={openId === "countdown" ? "fill" : "regular"}
							className="size-5"
						/>
					</Button>
				}
			/>

			{/*
			 * Screenshots no longer require a recording source: full screen and a
			 * selected area work on their own, so only the source capture mode is
			 * tied to `hasSelectedSource`.
			 *
			 * Recording a drawn region lives in this same menu: it used to be a
			 * second button that opened the very same area selector, so the bar showed
			 * two controls for one idea.
			 */}
			<ScreenshotButton
				sourceAvailable={hasSelectedSource || platform === "linux"}
				// Only offered where the capture helper really crops the frames: on
				// macOS the ScreenCaptureKit recorder has no source rectangle yet, and
				// the portal path on Linux cannot crop, so drawing an area there would
				// silently record the whole screen.
				onRecordRegion={
					isRegionRecordingSupported(platform)
						? () => {
								void selectCaptureRegion();
							}
						: undefined
				}
				onClearCaptureRegion={clearCaptureRegion}
				hasCaptureRegion={captureRegion !== null}
			/>

			<Button
				type="button"
				variant="destructive"
				size="icon"
				className={styles.electronNoDrag}
				onClick={
					hasSelectedSource || platform === "linux"
						? toggleRecording
						: () => {
								beginInteractiveHudAction();
								requestOpen("sources");
							}
				}
				disabled={countdownActive}
				title={
					hasSelectedSource || platform === "linux"
						? t("recording.record")
						: t("recording.chooseSourceToRecord")
				}
			>
				<div className={styles.recDot} />
			</Button>

			<Separator orientation="vertical" className="mx-[5px] h-6 self-center" />

			{homeButton}

			<Button
				variant="ghost"
				size="icon"
				iconSize="lg"
				onClick={() => window.electronAPI?.hudOverlayHide?.()}
				title={t("recording.hideHud")}
			>
				<MinusIcon className="size-5" />
			</Button>

			<Button
				variant="ghost"
				size="icon"
				iconSize="lg"
				onClick={() => window.electronAPI?.hudOverlayClose?.()}
				title={t("recording.closeApp")}
			>
				<XIcon className="size-5" />
			</Button>
		</>
	);

	const finalizingControls = (
		<div className={styles.finalizingState}>
			<ArrowClockwiseIcon size={15} className={styles.finalizingSpin} />
			<div className={styles.finalizingCopy}>
				<span>{t("recording.preparing", "Preparing recording")}</span>
				<small>{t("recording.preparingSubtitle", "Opening the editor in a moment")}</small>
			</div>
		</div>
	);

	const hudMode = finalizing ? "finalizing" : recording ? "recording" : "idle";
	const shouldAnimateHudLayout = !recording && !isHudDragging;

	return (
		<HudInteractionContext.Provider
			value={{ onMouseEnter: handleHudMouseEnter, onMouseLeave: handleHudMouseLeave }}
		>
			<div
				className="w-full flex justify-center bg-transparent overflow-visible items-end pb-5 pointer-events-none"
				style={{ height: "100vh" }}
			>
				<div
					ref={hudContentRef}
					className="flex items-center overflow-visible flex-col-reverse pointer-events-none"
				>
					<div className="flex flex-col items-center pointer-events-none p-2">
						<div>
							<motion.div
								ref={hudBarRef}
								data-hud-bar=""
								layout={shouldAnimateHudLayout}
								transition={hudStateTransition}
								className={`${styles.bar} launch-theme mb-2 pointer-events-auto`}
								onMouseEnter={handleHudMouseEnter}
								onMouseLeave={handleHudMouseLeave}
							>
								<div
									// On Linux the compositor drags the window itself; elsewhere the
									// pointer handlers move the compact HUD window through IPC.
									className={`flex items-center px-0.5 cursor-grab active:cursor-grabbing ${
										useAppRegionHudBarDrag ? styles.electronDrag : ""
									}`}
									onPointerDown={handleHudBarPointerDown}
									onPointerMove={handleHudBarPointerMove}
									onPointerUp={handleHudBarPointerUp}
									onPointerCancel={handleHudBarPointerUp}
								>
									<DotsThreeVerticalIcon
										weight="fill"
										size={18}
										className="text-[#6b6b78]"
									/>
								</div>

								<div className={styles.barStateViewport}>
									<AnimatePresence initial={false} mode="wait">
										<motion.div
											key={hudMode}
											layout={shouldAnimateHudLayout}
											className={styles.barState}
											initial={{
												opacity: 0,
												y: 10,
												scale: 0.985,
												filter: "blur(8px)",
											}}
											animate={{
												opacity: 1,
												y: 0,
												scale: 1,
												filter: "blur(0px)",
											}}
											exit={{
												opacity: 0,
												y: -10,
												scale: 0.985,
												filter: "blur(6px)",
											}}
											transition={hudStateTransition}
										>
											{finalizing
												? finalizingControls
												: recording
													? recordingControls
													: idleControls}
										</motion.div>
									</AnimatePresence>
								</div>
							</motion.div>
						</div>
					</div>
				</div>
			</div>
		</HudInteractionContext.Provider>
	);
}
