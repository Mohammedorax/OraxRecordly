import { fromFileUrl, resolveVideoUrl } from "../projectPersistence";
import type { createClipPlayback } from "./clipPlayback";
import {
	MAX_PREVIEW_SOURCE_SECONDS,
	PREVIEW_WINDOW_SECONDS,
	type ProxyQuality,
	proxySize,
} from "./proxyPlan";

export type PreviewStatus = "preparing" | "active" | "fallback";

type PendingPreview = {
	source: string;
	start: number;
	quality: ProxyQuality;
	adaptive: boolean;
	renderedQuality: ProxyQuality;
	build: ReturnType<Window["electronAPI"]["createPreviewProxy"]>;
	expiry?: ReturnType<typeof setTimeout>;
};
const ahead = new WeakMap<HTMLVideoElement, PendingPreview>();
export function previewDelay(video: HTMLVideoElement, start: number) {
	return ahead.get(video)?.start === start ? 0 : start === 0 ? 80 : 350;
}

/** The compressed preview is a disposable playback resource. Never replace the
 * original element's URL, even briefly, as it also supplies project metadata. */
export function attachPreviewProxy(
	original: HTMLVideoElement,
	url: string,
	transport: ReturnType<typeof createClipPlayback>,
	start = 0,
	quality: ProxyQuality = 720,
	status?: (value: PreviewStatus) => void,
	layer?: HTMLElement | null,
	adaptive = false,
	prefetchNext = true,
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
	const next = start + PREVIEW_WINDOW_SECONDS;
	const discardAhead = (job: PendingPreview) => {
		if (ahead.get(original) !== job) return;
		ahead.delete(original);
		clearTimeout(job.expiry);
		void api.releasePreviewProxy(job.source, job.start).catch(() => undefined);
	};
	const cached = ahead.get(original);
	const reusable =
		cached &&
		cached.source === source &&
		cached.start === start &&
		cached.quality === quality &&
		cached.adaptive === adaptive;
	const renderedQuality = reusable ? cached.renderedQuality : quality;
	const expectedSize =
		renderedQuality === quality
			? size
			: proxySize(original.videoWidth, original.videoHeight, renderedQuality);
	if (reusable) {
		clearTimeout(cached.expiry);
		ahead.delete(original);
	} else if (cached) discardAhead(cached);
	status?.("preparing");
	let released = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const proxy = document.createElement("video");
	proxy.playsInline = true;
	proxy.preload = "auto";
	proxy.className = "pointer-events-none absolute left-0 top-0 h-px w-px opacity-0";
	proxy.setAttribute("aria-hidden", "true");
	proxy.dataset.previewProxyMedia = "true";
	proxy.dataset.previewStart = String(start);
	// Do not decode or allocate a second video element. Only prepare a file
	// after playback has actually advanced and the current conversion is done.
	const prefetch = () => {
		if (
			released ||
			document.hidden ||
			proxy.paused ||
			proxy.seeking ||
			proxy.currentTime < (adaptive ? 2 : 1) ||
			next >= original.duration ||
			ahead.has(original)
		)
			return;
		proxy.removeEventListener("timeupdate", prefetch);
		// Never swap an active decoder mid-window. Use a smaller *next*
		// preview on overload and require a healthy window before recovering.
		let nextQuality = quality;
		if (adaptive && quality === 720 && proxy.getVideoPlaybackQuality) {
			const { totalVideoFrames: total, droppedVideoFrames: drops } =
				proxy.getVideoPlaybackQuality();
			const overloaded = total >= 30 && drops >= total * 0.1;
			const recovering = renderedQuality === 540 && (total < 30 || drops > total * 0.02);
			if (
				(overloaded || recovering) &&
				proxySize(original.videoWidth, original.videoHeight, 540)
			)
				nextQuality = 540;
		}
		const build = api
			.createPreviewProxy(source, next, nextQuality)
			.catch(() => ({ success: false }));
		const job: PendingPreview = {
			source,
			start: next,
			quality,
			adaptive,
			renderedQuality: nextQuality,
			build,
		};
		ahead.set(original, job);
		void build.then((result) => {
			if (!result.success) discardAhead(job);
		});
	};

	const release = () => {
		if (released) return;
		released = true;
		clearTimeout(timer);
		proxy.removeEventListener("error", fail);
		proxy.removeEventListener("loadeddata", ready);
		proxy.removeEventListener("timeupdate", prefetch);
		const pending = ahead.get(original);
		if (pending) {
			if (!document.hidden && (proxy.ended || proxy.currentTime >= duration - 0.15))
				pending.expiry = setTimeout(() => discardAhead(pending), 2000);
			else discardAhead(pending);
		}
		transport.setProxy(null);
		proxy.pause();
		proxy.removeAttribute("src");
		proxy.load();
		proxy.remove();
		void api.releasePreviewProxy(source, start).catch(() => undefined);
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
			!expectedSize ||
			proxy.videoWidth !== expectedSize.width ||
			proxy.videoHeight !== expectedSize.height ||
			!Number.isFinite(proxy.duration) ||
			Math.abs(duration - proxy.duration) > 0.05
		) {
			fail();
			return;
		}
		transport.setProxy(proxy, start, duration);
		if (prefetchNext && next < original.duration)
			proxy.addEventListener("timeupdate", prefetch);
		status?.("active");
	};

	const prepare = async () => {
		const result = await (reusable
			? cached.build
			: adaptive && !prefetchNext
				? api.createPreviewProxy(source, start, quality, true)
				: api.createPreviewProxy(source, start, quality));
		if (released) return;
		if (!result.success || !result.path) return fail();
		timer = setTimeout(fail, 30_000);
		const previewUrl = await resolveVideoUrl(result.path);
		if (released) return;
		if (/^https?:/i.test(previewUrl)) proxy.crossOrigin = "anonymous";
		proxy.addEventListener("loadeddata", ready, { once: true });
		proxy.addEventListener("error", fail);
		if (layer) layer.append(proxy);
		else original.after(proxy);
		proxy.src = previewUrl;
	};
	void prepare().catch(fail);
	return release;
}
