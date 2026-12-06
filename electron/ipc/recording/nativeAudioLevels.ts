export type NativeAudioLevel = { source: "microphone" | "system"; level: number };

export function splitNativeCaptureOutput(onLevel: (level: NativeAudioLevel) => void) {
	let pending = "";
	return (chunk: string): string => {
		const lines = (pending + chunk).split("\n");
		pending = lines.pop() ?? "";
		if (pending.length > 4096) {
			lines.push(pending);
			pending = "";
		}
		const logs: string[] = [];
		for (const line of lines) {
			const match = /^RECORDLY_AUDIO_LEVEL (microphone|system) (\d{1,3})\r?$/.exec(line);
			if (match) {
				const level = Number(match[2]);
				if (level <= 100)
					onLevel({ source: match[1] === "system" ? "system" : "microphone", level });
			} else {
				logs.push(line + "\n");
			}
		}
		return logs.join("");
	};
}
