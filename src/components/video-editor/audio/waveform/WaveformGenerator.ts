import { cacheBudgetMiB } from "@/lib/performancePreferences";
import { WAVEFORM_DEFAULT_PEAK_COUNT } from "../../timeline/core/constants";
import type { AudioPeaksData } from "../../timeline/core/timelineTypes";
import { getAudioResourceCacheScope, getAudioResourceVersionKey } from "../audioResourceVersion";
import { streamWaveform } from "./streamWaveform";
import WorkerConstructor from "./waveform.worker?worker";
import { VersionedWaveformCache } from "./waveformCache";

const MAX_WAVEFORM_PEAKS = 200_000;
const MAX_WAVEFORM_CACHE_ENTRIES = 24;

export class WaveformGenerator {
	private audioContext?: AudioContext;
	private worker?: Worker;
	private releaseTimer?: ReturnType<typeof setTimeout>;
	private queue = Promise.resolve();
	// Reserve at most one sixteenth of the device's cache budget for peaks.
	private peaksCache = new VersionedWaveformCache<AudioPeaksData>(
		MAX_WAVEFORM_CACHE_ENTRIES,
		(cacheBudgetMiB(
			(globalThis.navigator as Navigator & { deviceMemory?: number })?.deviceMemory ?? 4,
		) *
			1024 ** 2) /
			16,
		(value) => value.peaks.byteLength,
	);
	private pending = new Map<
		string,
		{ promise: Promise<AudioPeaksData>; controller: AbortController; consumers: number }
	>();
	private workerRequestSeq = 0;
	private workerResolvers = new Map<
		number,
		{ resolve: (peaks: Float32Array) => void; reject: (err: Error) => void }
	>();

	private getWorker() {
		if (this.worker) return this.worker;
		this.worker = new WorkerConstructor();

		this.worker.addEventListener(
			"message",
			(event: MessageEvent<{ requestId: number; peaks?: Float32Array; error?: string }>) => {
				const { requestId, peaks, error } = event.data;
				const resolver = this.workerResolvers.get(requestId);
				if (!resolver) return;

				this.workerResolvers.delete(requestId);
				if (error) {
					resolver.reject(new Error(error));
				} else if (peaks) {
					resolver.resolve(peaks);
				} else {
					resolver.reject(new Error("No waveform data received"));
				}
			},
		);

		this.worker.addEventListener("error", (error: ErrorEvent) => {
			console.error("[WaveformGenerator] Worker fatal error:", error);
			const fatalError = error.error ?? new Error(error.message || "Worker crashed");

			// Reject all pending requests if the worker itself crashes
			for (const resolver of this.workerResolvers.values()) {
				resolver.reject(fatalError);
			}
			this.workerResolvers.clear();
			this.worker?.terminate();
			this.worker = undefined;
		});
		return this.worker;
	}

	private scheduleRelease() {
		if (this.pending.size) return;
		clearTimeout(this.releaseTimer);
		this.releaseTimer = setTimeout(() => {
			this.worker?.terminate();
			this.worker = undefined;
			void this.audioContext?.close().catch(() => undefined);
			this.audioContext = undefined;
		}, 10_000);
	}

	private computePeaksWithWorker(
		channels: Float32Array[],
		samples: number,
	): Promise<Float32Array> {
		return new Promise((resolve, reject) => {
			const requestId = ++this.workerRequestSeq;
			this.getWorker().postMessage(
				{
					requestId,
					channels,
					samples,
				},
				channels.map((c) => c.buffer),
			);
			this.workerResolvers.set(requestId, { resolve, reject });
		});
	}

	public async generate(
		url: string,
		peakCount = WAVEFORM_DEFAULT_PEAK_COUNT,
		resourceVersion = 0,
		signal?: AbortSignal,
	): Promise<AudioPeaksData> {
		signal?.throwIfAborted();
		const cacheScope = `${getAudioResourceCacheScope(url)}::${peakCount}`;
		const cacheKey = getAudioResourceVersionKey(cacheScope, resourceVersion);
		this.peaksCache.activate(cacheScope, cacheKey);
		const cached = this.peaksCache.get(cacheKey);
		if (cached) return cached;

		let inflight = this.pending.get(cacheKey);
		if (!inflight || inflight.controller.signal.aborted) {
			clearTimeout(this.releaseTimer);
			const controller = new AbortController();
			// Serial decoding bounds transient PCM buffers when many clips mount together.
			const request = this.queue
				.then(async () => {
					controller.signal.throwIfAborted();
					const response = await fetch(url, { signal: controller.signal });
					if (!response.ok) {
						throw new Error(`Failed to load media: ${response.status}`);
					}

					const bytes = Number(response.headers?.get("content-length"));
					if (
						bytes >= 16 * 1024 ** 2 &&
						/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url)
					) {
						await response.body?.cancel();
						try {
							const result = await streamWaveform(
								url,
								peakCount,
								MAX_WAVEFORM_PEAKS,
								controller.signal,
							);
							controller.signal.throwIfAborted();
							this.peaksCache.setIfCurrent(cacheScope, cacheKey, result);
							return result;
						} catch (error) {
							// Do not fall back to allocating an entire multi-gigabyte movie.
							controller.signal.throwIfAborted();
							if (bytes > 64 * 1024 ** 2) throw error;
						}
					}
					const body = response.bodyUsed
						? await fetch(url, { signal: controller.signal })
						: response;
					if (!body.ok) throw new Error(`Failed to load media: ${body.status}`);
					const arrayBuffer = await body.arrayBuffer();
					controller.signal.throwIfAborted();
					this.audioContext ??= new AudioContext();
					const decoded = await this.audioContext.decodeAudioData(arrayBuffer);
					controller.signal.throwIfAborted();
					const adaptivePeakCount = Math.max(
						peakCount,
						Math.floor(decoded.duration * 500),
					);
					const boundedPeakCount = Math.min(adaptivePeakCount, MAX_WAVEFORM_PEAKS);
					const channels: Float32Array[] = [];
					for (let i = 0; i < decoded.numberOfChannels; i++) {
						// We slice to transfer the underlying buffer to the worker
						channels.push(decoded.getChannelData(i).slice());
					}

					const peaks = await this.computePeaksWithWorker(channels, boundedPeakCount);
					controller.signal.throwIfAborted();

					const result: AudioPeaksData = {
						peaks,
						durationMs: decoded.duration * 1000,
					};
					this.peaksCache.setIfCurrent(cacheScope, cacheKey, result);
					return result;
				})
				.finally(() => {
					if (this.pending.get(cacheKey)?.controller !== controller) return;
					this.pending.delete(cacheKey);
					this.peaksCache.deactivateIfCurrent(cacheScope, cacheKey);
					this.scheduleRelease();
				});
			this.queue = request.then(
				() => undefined,
				() => undefined,
			);
			inflight = { promise: request, controller, consumers: 0 };
			this.pending.set(cacheKey, inflight);
		}
		const shared = inflight;
		shared.consumers++;
		const detach = () => {
			if (--shared.consumers === 0) shared.controller.abort();
		};
		signal?.addEventListener("abort", detach, { once: true });
		try {
			const data = await shared.promise;
			signal?.throwIfAborted();
			return data;
		} finally {
			signal?.removeEventListener("abort", detach);
			if (!signal?.aborted) shared.consumers--;
		}
	}
}

export const waveformGenerator = new WaveformGenerator();
