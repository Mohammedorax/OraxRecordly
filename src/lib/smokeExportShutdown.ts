// Only the headless export window registers a root. Release the preview,
// decoder and canvas while the Chromium GPU channel is still alive.
let unmount: (() => void) | undefined;

export function registerSmokeRoot(cleanup: () => void) {
	unmount = cleanup;
}

export async function closeSmokeWindow() {
	const release = unmount;
	unmount = undefined;
	try {
		if (release) {
			release();
			// Allow the compositor to present the cleared surface before shutdown.
			// Hidden windows may never receive an animation frame.
			await new Promise<void>((resolve) => {
				let frame: number;
				const finish = () => {
					clearTimeout(deadline);
					cancelAnimationFrame(frame);
					resolve();
				};
				const deadline = setTimeout(finish, 250);
				frame = requestAnimationFrame(() => {
					frame = requestAnimationFrame(finish);
				});
			});
		}
	} catch (error) {
		console.warn("[smoke-export] Renderer cleanup failed", error);
	} finally {
		window.close();
	}
}
