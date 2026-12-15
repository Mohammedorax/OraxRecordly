import { fromFileUrl, resolveVideoUrl } from "../projectPersistence";
import type { createClipPlayback } from "./clipPlayback";
import {
	MAX_PREVIEW_SOURCE_SECONDS,
	PREVIEW_WINDOW_SECONDS,
	type ProxyQuality,
	proxySize,
} from "./proxyPlan";

export type PreviewStatus = "preparing" | "active" | "fallback";

/** The compressed preview is a disposable playback resource. Never replace the
 * original element's URL, even briefly, as it also supplies project metadata. */
export function attachPreviewProxy(
	original: HTMLVideoElement,
	url: string,
	transport: ReturnType<typeof createClipPlayback>,
	start = 0,
	quality: ProxyQuality = 720,
	status?: (value: PreviewStatus) => void,
) {
	const api = window.electronAPI;
	const size = proxySize(original.videoWidth, original.videoHeight, quality);
	if (Math.max(original.videoWidth, original.videoHeight) < 2048) return;
	if (
		!api?.createPreviewProxy ||
		!api.releasePreviewProxy ||
		!size ||
		!Number.isFinite(original.duration) ||
		original.duration <= start ||
		original.duration > MAX_PREVIEW_SOURCE_SECONDS
	)
		return status?.("fallback");

	const source = fromFileUrl(url);
	if (!/\.(mp4|mov)$/i.test(source) || /^(https?:|blob:|data:)/i.test(source))
		return status?.("fallback");
	const duration = Math.min(PREVIEW_WINDOW_SECONDS, original.duration - start);
	status?.("preparing");
	let released = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const proxy = document.createElement("video");
	proxy.playsInline = true;
	proxy.preload = "auto";
	proxy.className = "pointer-events-none absolute left-0 top-0 h-px w-px opacity-0";
	proxy.setAttribute("aria-hidden", "true");
	proxy.dataset.previewProxyMedia = "true";

	const release = () => {
		if (released) return;
		released = true;
		clearTimeout(timer);
		proxy.removeEventListener("error", fail);
		proxy.removeEventListener("loadeddata", ready);
		transport.setProxy(null);
		proxy.pause();
		proxy.removeAttribute("src");
		proxy.load();
		proxy.remove();
		void api.releasePreviewProxy(source).catch(() => undefined);
	};
	const fail = () => {
		if (released) return;
		status?.("fallback");
		release();
	};
	const ready = () => {
		if (released) return;
		clearTimeout(timer);
		if (
			proxy.videoWidth !== size.width ||
			proxy.videoHeight !== size.height ||
			!Number.isFinite(proxy.duration) ||
			Math.abs(duration - proxy.duration) > 0.05
		) {
			fail();
			return;
		}
		transport.setProxy(proxy, start, duration);
		status?.("active");
	};

	const prepare = async () => {
		const result = await api.createPreviewProxy(source, start, quality);
		if (released) return;
		if (!result.success || !result.path) return fail();
		timer = setTimeout(fail, 30_000);
		const previewUrl = await resolveVideoUrl(result.path);
		if (released) return;
		if (/^https?:/i.test(previewUrl)) proxy.crossOrigin = "anonymous";
		proxy.addEventListener("loadeddata", ready, { once: true });
		proxy.addEventListener("error", fail);
		original.after(proxy);
		proxy.src = previewUrl;
	};
	void prepare().catch(fail);
	return release;
}
