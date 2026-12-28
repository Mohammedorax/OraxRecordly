import { afterEach, describe, expect, it, vi } from "vitest";
import { attachPreviewProxy } from "./previewProxy";
import { canPresentProxyDirectly, needsCompositedAnnotations } from "./proxyPlan";

it("keeps cropped, masked or annotated footage on the compositor", () => {
	const full = { x: 0, y: 0, width: 1, height: 1 };
	expect(canPresentProxyDirectly(full, false, 0)).toBe(true);
	expect(canPresentProxyDirectly(undefined, false, 0)).toBe(true);
	expect(canPresentProxyDirectly({ ...full, x: 0.01 }, false, 0)).toBe(false);
	expect(canPresentProxyDirectly({ ...full, height: 0.99 }, false, 0)).toBe(false);
	expect(canPresentProxyDirectly(full, true, 0)).toBe(false);
	expect(canPresentProxyDirectly(full, false, 8)).toBe(false);
	expect(canPresentProxyDirectly(full, false, 8, true)).toBe(true);
	expect(canPresentProxyDirectly(full, true, 8, true)).toBe(false);
	expect(canPresentProxyDirectly({ ...full, x: 0.1 }, false, 8, true)).toBe(false);
	expect(
		needsCompositedAnnotations([{ type: "text" }, { type: "image" }, { type: "figure" }]),
	).toBe(false);
	expect(needsCompositedAnnotations([{ type: "text" }, { type: "blur" }])).toBe(true);
	expect(needsCompositedAnnotations([{ type: "unknown" }])).toBe(true);
});

const url = "http://127.0.0.1:34117/video?i=token";

function fixture() {
	const original = {
		src: url,
		videoWidth: 3840,
		videoHeight: 2160,
		duration: 12,
		after: vi.fn(),
	} as unknown as HTMLVideoElement;
	const proxy = Object.assign(new EventTarget(), {
		videoWidth: 1280,
		videoHeight: 720,
		duration: 12,
		dataset: {},
		pause: vi.fn(),
		load: vi.fn(),
		remove: vi.fn(),
		removeAttribute: vi.fn(),
		setAttribute: vi.fn(),
	});
	const api = {
		resolveMediaTokenSync: vi.fn(() => "/tmp/real recording.mp4"),
		createPreviewProxy: vi.fn(async () => ({ success: true, path: "/tmp/preview.mp4" })),
		releasePreviewProxy: vi.fn(async () => undefined),
		getLocalMediaUrl: vi.fn(async () => ({
			success: true,
			url: "http://localhost:34117/video?i=preview",
		})),
	};
	vi.stubGlobal("window", { electronAPI: api });
	vi.stubGlobal("document", { createElement: () => proxy });
	const setProxy = vi.fn();
	const transport = { setProxy } as unknown as Parameters<typeof attachPreviewProxy>[2];
	const attach = () => attachPreviewProxy(original, url, transport);
	return { attach, original, proxy, api, setProxy, transport };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

it("marks only on-demand automatic conversions as interruptible", () => {
	const { original, transport, api } = fixture();
	const release = attachPreviewProxy(
		original,
		url,
		transport,
		0,
		720,
		undefined,
		null,
		true,
		false,
	);
	expect(api.createPreviewProxy).toHaveBeenCalledWith("/tmp/real recording.mp4", 0, 720, true);
	release?.();
});

describe("temporary preview lifecycle", () => {
	it("adapts only the following window under pressure and restores detail after recovery", async () => {
		const { original, proxy, api, transport, setProxy } = fixture();
		Object.assign(original, { duration: 91 });
		const quality = { totalVideoFrames: 100, droppedVideoFrames: 21 };
		Object.assign(proxy, {
			duration: 30,
			paused: false,
			currentTime: 2.5,
			getVideoPlaybackQuality: () => quality,
		});
		const first = attachPreviewProxy(original, url, transport, 0, 720, undefined, null, true);
		await vi.waitFor(() => expect(original.after).toHaveBeenCalledOnce());
		proxy.dispatchEvent(new Event("loadeddata"));
		proxy.dispatchEvent(new Event("timeupdate"));
		expect(api.createPreviewProxy).toHaveBeenLastCalledWith("/tmp/real recording.mp4", 30, 540);
		expect(setProxy).toHaveBeenLastCalledWith(proxy, 0, 30);
		Object.assign(proxy, { currentTime: 30 });
		first?.();
		Object.assign(proxy, { currentTime: 3, videoWidth: 960, videoHeight: 540 });
		quality.droppedVideoFrames = 1;
		const second = attachPreviewProxy(original, url, transport, 30, 720, undefined, null, true);
		await vi.waitFor(() => expect(original.after).toHaveBeenCalledTimes(2));
		proxy.dispatchEvent(new Event("loadeddata"));
		expect(setProxy).toHaveBeenLastCalledWith(proxy, 30, 30);
		proxy.dispatchEvent(new Event("timeupdate"));
		expect(api.createPreviewProxy).toHaveBeenLastCalledWith("/tmp/real recording.mp4", 60, 720);
		expect(api.createPreviewProxy).toHaveBeenCalledTimes(3);
		second?.();
	});
	it("prepares one adjacent file only during playback and reuses it at the boundary", async () => {
		const { original, proxy, api, transport } = fixture();
		const layer = { append: vi.fn() } as unknown as HTMLElement;
		Object.assign(original, { duration: 81 });
		Object.assign(proxy, { duration: 30, paused: true, currentTime: 3 });
		const first = attachPreviewProxy(original, url, transport, 0, 720, undefined, layer);
		await vi.waitFor(() => expect(layer.append).toHaveBeenCalledOnce());
		proxy.dispatchEvent(new Event("loadeddata"));
		proxy.dispatchEvent(new Event("timeupdate"));
		expect(api.createPreviewProxy).toHaveBeenCalledOnce();
		Object.assign(proxy, { paused: false });
		proxy.dispatchEvent(new Event("timeupdate"));
		proxy.dispatchEvent(new Event("timeupdate"));
		expect(api.createPreviewProxy).toHaveBeenLastCalledWith("/tmp/real recording.mp4", 30, 720);
		Object.assign(proxy, { currentTime: 30 });
		first?.();
		const second = attachPreviewProxy(original, url, transport, 30, 720, undefined, layer);
		await vi.waitFor(() => expect(layer.append).toHaveBeenCalledTimes(2));
		expect(api.createPreviewProxy).toHaveBeenCalledTimes(2);
		expect(api.releasePreviewProxy).toHaveBeenCalledExactlyOnceWith(
			"/tmp/real recording.mp4",
			0,
		);
		second?.();
		expect(api.releasePreviewProxy).toHaveBeenLastCalledWith("/tmp/real recording.mp4", 30);
	});
	it("uses the playhead window and economy tier for a long clip", async () => {
		const { original, proxy, api, transport, setProxy } = fixture();
		Object.assign(original, { duration: 3607, videoWidth: 2560, videoHeight: 1440 });
		Object.assign(proxy, { duration: 7, videoWidth: 960, videoHeight: 540 });
		const status = vi.fn();
		const release = attachPreviewProxy(original, url, transport, 3600, 540, status);
		expect(status).toHaveBeenLastCalledWith("preparing");
		await vi.waitFor(() => expect(original.after).toHaveBeenCalledWith(proxy));
		expect(api.createPreviewProxy).toHaveBeenCalledWith("/tmp/real recording.mp4", 3600, 540);
		proxy.dispatchEvent(new Event("loadeddata"));
		expect(setProxy).toHaveBeenCalledWith(proxy, 3600, 7);
		expect(status).toHaveBeenLastCalledWith("active");
		release?.();
		expect(api.releasePreviewProxy).toHaveBeenCalledOnce();
	});
	it("keeps the original URL and cleans up only once after a decoder error", async () => {
		const { attach, original, proxy, api, setProxy } = fixture();
		const release = attach();
		await vi.waitFor(() => expect(original.after).toHaveBeenCalledWith(proxy));
		expect(api.createPreviewProxy).toHaveBeenCalledWith("/tmp/real recording.mp4", 0, 720);
		expect(setProxy).not.toHaveBeenCalled();
		proxy.dispatchEvent(new Event("loadeddata"));
		expect(setProxy).toHaveBeenLastCalledWith(proxy, 0, 12);
		proxy.dispatchEvent(new Event("error"));
		expect(setProxy).toHaveBeenLastCalledWith(null);
		release?.();
		expect(original.src).toBe(url);
		expect(proxy.removeAttribute).toHaveBeenCalledWith("src");
		expect(proxy.remove).toHaveBeenCalledOnce();
		expect(api.releasePreviewProxy).toHaveBeenCalledExactlyOnceWith(
			"/tmp/real recording.mp4",
			0,
		);
	});

	it("ignores a late proxy after changing projects", async () => {
		const { attach, original, proxy, api, setProxy } = fixture();
		attach()?.();
		await Promise.resolve();
		proxy.dispatchEvent(new Event("loadeddata"));
		expect(original.after).not.toHaveBeenCalled();
		expect(api.getLocalMediaUrl).not.toHaveBeenCalled();
		expect(api.releasePreviewProxy).toHaveBeenCalledOnce();
		expect(setProxy).not.toHaveBeenCalledWith(proxy);
	});

	it.each([
		{ duration: 11.5 },
		{ videoWidth: 1200 },
	])("refuses mismatched metadata %o", async (metadata) => {
		const { attach, original, proxy, api, setProxy } = fixture();
		Object.assign(proxy, metadata);
		attach();
		await vi.waitFor(() => expect(original.after).toHaveBeenCalled());
		proxy.dispatchEvent(new Event("loadeddata"));
		expect(api.releasePreviewProxy).toHaveBeenCalledOnce();
		expect(setProxy).not.toHaveBeenCalledWith(proxy);
	});
});
