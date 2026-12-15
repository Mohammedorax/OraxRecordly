import { Button } from "@/components/ui/button";
import { useScopedT } from "@/contexts/I18nContext";
import { normalizeSpeechEnhancement, type SpeechEnhancementOptions } from "@/lib/audioEnhancement";
import { SliderControl } from "../SliderControl";

export function SpeechEnhancementControls({
	options,
	busy,
	enabled,
	onChange,
	onApply,
}: {
	options?: SpeechEnhancementOptions;
	busy?: boolean;
	enabled?: boolean;
	onChange?: (value: SpeechEnhancementOptions) => void;
	onApply?: () => void;
}) {
	const t = useScopedT("settings");
	const values = normalizeSpeechEnhancement(options);
	return (
		<details className="text-xs">
			<summary className="cursor-pointer py-2">
				{t("audio.customizeEnhancement", "Customize speech enhancement")}
			</summary>
			<fieldset disabled={busy} className="flex flex-col gap-3 disabled:opacity-60">
				<p className="text-muted-foreground">
					{t(
						"audio.customizationHint",
						"Changes are processed only when you enable enhancement or press Apply. Zero disables noise reduction and low-cut filtering.",
					)}
				</p>
				{(
					[
						[
							"noiseReductionDb",
							t("audio.noiseReduction", "Noise reduction"),
							0,
							18,
							1,
							"dB",
						],
						["highPassHz", t("audio.lowCut", "Low-cut filter"), 0, 150, 5, "Hz"],
						[
							"compressionRatio",
							t("audio.compression", "Voice compression"),
							1,
							4,
							0.25,
							"×",
						],
						["gainDb", t("audio.outputGain", "Output gain"), -6, 6, 0.5, "dB"],
					] as const
				).map(([key, label, min, max, step, unit]) => (
					<SliderControl
						key={key}
						disabled={busy}
						label={label}
						min={min}
						max={max}
						step={step}
						value={values[key]}
						onChange={(value) => onChange?.({ ...values, [key]: value })}
						formatValue={(value) => `${value} ${unit}`}
					/>
				))}
				<Button variant="secondary" size="sm" disabled={busy || !enabled} onClick={onApply}>
					{t("audio.applyEnhancement", "Apply enhancement settings")}
				</Button>
			</fieldset>
		</details>
	);
}
