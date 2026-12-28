// gif.js 0.2 worker protocol. Encode independent frames in parallel and
// append the GIF trailer once, after the actual last frame (including gaps).
type EncodedFrame = {
	index: number;
	data: Uint8Array<ArrayBuffer>[];
	cursor: number;
	pageSize: number;
};

export function gifDelayMs(index: number, fps: number) {
	return 10 * (Math.round(((index + 1) * 100) / fps) - Math.round((index * 100) / fps));
}

export class GifFrameQueue {
	private readonly workers: Worker[] = [];
	private readonly idle: Worker[] = [];
	private readonly parts: Blob[] = [];
	private count = 0;
	private readonly limit: number;
	private failure: Error | null = null;
	private wake?: () => void;

	constructor(
		private readonly url: string,
		private readonly width: number,
		private readonly height: number,
		private readonly repeat: number,
		private readonly fps: number,
	) {
		// Aim for <=64 MiB of in-flight raw pixels, with at least one frame.
		this.limit = Math.max(
			1,
			Math.min(
				8,
				(navigator.hardwareConcurrency || 4) - 1,
				Math.floor((64 * 1024 ** 2) / (width * height * 4)),
			),
		);
	}
	private notify() {
		this.wake?.();
		this.wake = undefined;
	}
	private wait() {
		return new Promise<void>((resolve) => {
			this.wake = resolve;
		});
	}
	private spawn() {
		const worker = new Worker(this.url);
		this.workers.push(worker);
		worker.onerror = () => this.abort(new Error("GIF worker failed"));
		worker.onmessageerror = () => this.abort(new Error("Invalid GIF worker message"));
		worker.onmessage = ({ data }: MessageEvent<EncodedFrame>) => {
			if (this.failure) return;
			try {
				const pages = data.data;
				const last = pages.length - 1;
				if (
					last < 0 ||
					data.cursor > data.pageSize ||
					data.index < 0 ||
					data.index >= this.count
				)
					throw new Error("Invalid encoded GIF frame");
				pages[last] = pages[last].subarray(0, data.cursor);
				this.parts[data.index] = new Blob(pages);
				this.idle.push(worker);
				this.notify();
			} catch (error) {
				this.abort(error instanceof Error ? error : new Error("GIF assembly failed"));
			}
		};
		return worker;
	}
	// Single producer: wait for capacity before reading any pixels.
	async add(canvas: HTMLCanvasElement) {
		while (!this.failure && !this.idle.length && this.workers.length >= this.limit)
			await this.wait();
		if (this.failure) throw this.failure;
		const worker = this.idle.pop() ?? this.spawn();
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Missing GIF source canvas");
		const data = ctx.getImageData(0, 0, this.width, this.height).data;
		const index = this.count++;
		worker.postMessage(
			{
				index,
				last: false,
				width: this.width,
				height: this.height,
				repeat: this.repeat,
				delay: gifDelayMs(index, this.fps),
				quality: 10,
				dither: "FloydSteinberg",
				transparent: null,
				globalPalette: false,
				canTransfer: true,
				data,
			},
			[data.buffer],
		);
	}
	async finish(progress: (value: number) => void) {
		if (!this.count) throw new Error("No GIF frames rendered");
		while (!this.failure && this.idle.length < this.workers.length) {
			await this.wait();
			if (!this.failure)
				progress(
					Math.round(
						(100 * (this.count - this.workers.length + this.idle.length)) / this.count,
					),
				);
		}
		if (this.failure) throw this.failure;
		return new Blob([...this.parts, new Uint8Array([0x3b])], { type: "image/gif" });
	}
	abort(error = new Error("Export cancelled")) {
		this.failure ??= error;
		for (const worker of this.workers) worker.terminate();
		this.workers.length = this.idle.length = this.parts.length = 0;
		this.notify();
	}
}
