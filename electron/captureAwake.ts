import { powerSaveBlocker } from "electron";

// Independent from exports: ending one activity must not suspend the other.
let token: number | null = null;
export function setCaptureAwake(active: boolean) {
	try {
		if (active) {
			if (token === null || !powerSaveBlocker.isStarted(token))
				token = powerSaveBlocker.start("prevent-app-suspension");
		} else if (token !== null) {
			if (powerSaveBlocker.isStarted(token)) powerSaveBlocker.stop(token);
			token = null;
		}
	} catch (error) {
		console.warn("Recording power management unavailable", error);
	}
}
