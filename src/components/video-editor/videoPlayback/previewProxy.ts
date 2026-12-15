import { fromFileUrl, resolveVideoUrl } from "../projectPersistence";
import type { createClipPlayback } from "./clipPlayback";

/** The compressed preview is a disposable playback resource. Never replace the
 * original element's URL, even briefly, as it also supplies project metadata. */
export function attachPreviewProxy(
	original: HTMLVideoElement,
	url: string,
	transport: ReturnType<typeof createClipPlayback>,
) {
	const api = window.electronAPI;
	if (
		!api?.createPreviewProxy ||
		!api.releasePreviewProxy ||
		Math.max(original.videoWidth, original.videoHeight) !== 3840 ||
		Math.min(original.videoWidth, original.videoHeight) !== 2160 ||
		!Number.isFinite(original.duration) ||
		original.duration <= 0 ||
		original.duration > 900
	)
		return;

	const source = fromFileUrl(url);
	if (!/\.(mp4|mov)$/i.test(source) || /^(https?:|blob:|data:)/i.test(source)) return;
	let released = false;
	const proxy = document.createElement("video");
	proxy.playsInline = true;
	proxy.preload = "auto";
	proxy.className = "pointer-events-none absolute left-0 top-0 h-px w-px opacity-0";
	proxy.setAttribute("aria-hidden", "true");
	proxy.dataset.previewProxyMedia = "true";

	const release = () => {
		if (released) return;
		released = true;
		proxy.removeEventListener("error", release);
		proxy.removeEventListener("loadeddata", ready);
		transport.setProxy(null);
		proxy.pause();
		proxy.removeAttribute("src");
		proxy.load();
		proxy.remove();
		void api.releasePreviewProxy(source).catch(() => undefined);
	};
	const ready = () => {
		if (released) return;
		if (
			proxy.videoWidth * original.videoHeight !== original.videoWidth * proxy.videoHeight ||
			proxy.videoWidth <= 0 ||
			!Number.isFinite(proxy.duration) ||
			Math.abs(original.duration - proxy.duration) > 0.05
		) {
			release();
			return;
		}
		transport.setProxy(proxy);
	};

	const prepare = async () => {
		const result = await api.createPreviewProxy(source);
		if (released) return;
		if (!result.success || !result.path) return release();
		const previewUrl = await resolveVideoUrl(result.path);
		if (released) return;
		if (/^https?:/i.test(previewUrl)) proxy.crossOrigin = "anonymous";
		proxy.addEventListener("loadeddata", ready, { once: true });
		proxy.addEventListener("error", release);
		original.after(proxy);
		proxy.src = previewUrl;
	};
	void prepare().catch(release);
	return release;
}
