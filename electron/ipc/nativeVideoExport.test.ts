import { describe, expect, it } from "vitest";
import { getSquirclePathPoints } from "../../src/lib/geometry/squircle";
import { ATEMPO_FILTER_EPSILON } from "./ffmpeg/filters";
import {
	buildEditedTrackSourceAudioFilter,
	buildNativeConcatArgs,
	buildNativeCudaOverlayStaticLayoutArgs,
	buildNativeH264StreamExportArgs,
	buildNativePrecompositedStaticLayoutArgs,
	buildNativeScalePadStaticLayoutArgs,
	buildNativeStaticBackgroundRenderArgs,
	buildNativeStaticLayoutChunks,
	buildNativeVideoExportArgs,
	buildTrimmedSourceAudioFilter,
	createNativeSquircleMaskPgmBuffer,
	FFMPEG_BT709_VIDEO_COLOR_ARGS,
	isNativeCudaCompositorUnavailable,
	isNativeCudaOutOfMemory,
	softwareExportThreads,
} from "./nativeVideoExport";

it("reserves CPU capacity while bounding separate encoder and filter pools", () => {
	for (let cores = 1; cores <= 256; cores++) {
		const { encode, decode, filters } = softwareExportThreads(cores, true);
		const idle = softwareExportThreads(cores, false);
		expect(idle.encode).toBe(Math.min(16, cores));
		expect(idle.encode).toBeGreaterThanOrEqual(encode);
		expect(idle.decode).toBe(Math.min(4, idle.encode));
		expect(idle.filters).toBe(Math.min(2, idle.encode));
		expect(encode).toBeGreaterThanOrEqual(1);
		expect(encode).toBe(Math.max(1, Math.min(16, Math.floor(cores / 2))));
		expect(encode).toBeLessThanOrEqual(Math.min(16, Math.max(1, cores - 1)));
		expect(decode).toBe(Math.min(4, encode));
		expect(filters).toBe(Math.min(2, encode));
	}
});

it("tags browser H.264 stream copies consistently without transcoding", () => {
	const args = buildNativeH264StreamExportArgs({ frameRate: 60, outputPath: "out.mp4" });
	expect(args.slice(args.indexOf("-c:v"))).toEqual([
		"-c:v",
		"copy",
		...FFMPEG_BT709_VIDEO_COLOR_ARGS,
		"-movflags",
		"+faststart+write_colr",
		"out.mp4",
	]);
});

it.each([
	["fast", "25"],
	["balanced", "22"],
	["quality", "19"],
] as const)("encodes software H.264 with capped constant quality in %s mode", (encodingMode, crf) => {
	const args = buildNativeVideoExportArgs(
		"libx264",
		{
			width: 1280,
			height: 720,
			frameRate: 30,
			bitrate: 4_000_000,
			encodingMode,
		},
		"output.mp4",
	);
	expect(args[args.indexOf("-crf") + 1]).toBe(crf);
	expect(args[args.indexOf("-maxrate") + 1]).toBe("4800000");
	expect(args).not.toContain("-b:v");
});

it("retries a Linux FFmpeg build lacking NVENC options without retrying media or disk errors", () => {
	expect(
		isNativeCudaCompositorUnavailable(
			"Unrecognized option 'rc'.\nError splitting the argument list",
		),
	).toBe(true);
	expect(isNativeCudaCompositorUnavailable("Cannot load libcuda.so.1")).toBe(true);
	expect(isNativeCudaCompositorUnavailable("h264_nvenc: No space left on device")).toBe(false);
	expect(isNativeCudaCompositorUnavailable("Invalid data found when processing input")).toBe(
		false,
	);
});

describe("buildTrimmedSourceAudioFilter", () => {
	it("concatenates trimmed source segments into a single output label", () => {
		expect(
			buildTrimmedSourceAudioFilter([
				{ startMs: 0, endMs: 2_000 },
				{ startMs: 4_000, endMs: 6_000 },
			]),
		).toBe(
			"[1:a]atrim=start=0.000:end=2.000,asetpts=PTS-STARTPTS[trimmed_audio_0];" +
				"[1:a]atrim=start=4.000:end=6.000,asetpts=PTS-STARTPTS[trimmed_audio_1];" +
				"[trimmed_audio_0][trimmed_audio_1]concat=n=2:v=0:a=1[aout]",
		);
	});
});

describe("buildEditedTrackSourceAudioFilter", () => {
	it("builds a concat filtergraph that applies tempo filters for speed changes", () => {
		const filter = buildEditedTrackSourceAudioFilter(
			[
				{ startMs: 0, endMs: 2_000, speed: 1 },
				{ startMs: 2_000, endMs: 6_000, speed: 1.5 },
			],
			44_100,
		);

		expect(filter).toBe(
			"[1:a]atrim=start=0.000:end=2.000,asetpts=PTS-STARTPTS[edited_audio_0];" +
				"[1:a]atrim=start=2.000:end=6.000,asetpts=PTS-STARTPTS,atempo=1.500000[edited_audio_1];" +
				"[edited_audio_0][edited_audio_1]concat=n=2:v=0:a=1[aout]",
		);
	});

	it("builds a filtergraph for slowdown segments with a tempo filter", () => {
		const filter = buildEditedTrackSourceAudioFilter(
			[{ startMs: 0, endMs: 2_000, speed: 0.5 }],
			44_100,
		);

		expect(filter).toBe(
			"[1:a]atrim=start=0.000:end=2.000,asetpts=PTS-STARTPTS,atempo=0.500000[edited_audio_0];" +
				"[edited_audio_0]anull[aout]",
		);
	});

	it("treats near-unity speed changes as unchanged audio", () => {
		const filter = buildEditedTrackSourceAudioFilter(
			[{ startMs: 0, endMs: 2_000, speed: 1.0002 }],
			44_100,
		);

		expect(filter).toBe(
			"[1:a]atrim=start=0.000:end=2.000,asetpts=PTS-STARTPTS[edited_audio_0];" +
				"[edited_audio_0]anull[aout]",
		);
	});

	it("treats exact epsilon speed changes as unchanged audio", () => {
		for (const speed of [1 - ATEMPO_FILTER_EPSILON, 1 + ATEMPO_FILTER_EPSILON]) {
			const filter = buildEditedTrackSourceAudioFilter(
				[{ startMs: 0, endMs: 2_000, speed }],
				44_100,
			);

			expect(filter).toBe(
				"[1:a]atrim=start=0.000:end=2.000,asetpts=PTS-STARTPTS[edited_audio_0];" +
					"[edited_audio_0]anull[aout]",
			);
		}
	});

	it("returns null when the edited-track filtergraph inputs are incomplete", () => {
		expect(buildEditedTrackSourceAudioFilter([], 44_100)).toBeNull();
		expect(
			buildEditedTrackSourceAudioFilter(
				[{ startMs: 0, endMs: 2_000, speed: 1.5 }],
				Number.NaN,
			),
		).toBeNull();
	});

	it("returns null when the edited-track segments are malformed", () => {
		expect(
			buildEditedTrackSourceAudioFilter(
				[{ startMs: Number.NaN, endMs: 2_000, speed: 1.5 }],
				44_100,
			),
		).toBeNull();
		expect(
			buildEditedTrackSourceAudioFilter([{ startMs: 0, endMs: 2_000, speed: 0 }], 44_100),
		).toBeNull();
		expect(
			buildEditedTrackSourceAudioFilter([{ startMs: 0, endMs: 2_000, speed: -1 }], 44_100),
		).toBeNull();
		expect(
			buildEditedTrackSourceAudioFilter(
				[{ startMs: 0, endMs: 2_000, speed: Number.NaN }],
				44_100,
			),
		).toBeNull();
		expect(
			buildEditedTrackSourceAudioFilter([{ startMs: 0, endMs: 2_000, speed: 1 }], 0.4),
		).toBeNull();
		expect(
			buildEditedTrackSourceAudioFilter([{ startMs: -100, endMs: 2_000, speed: 1 }], 44_100),
		).toBeNull();
		expect(
			buildEditedTrackSourceAudioFilter(
				[{ startMs: 0, endMs: 2_000, speed: Number.MAX_SAFE_INTEGER }],
				44_100,
			),
		).toBeNull();
	});
});

describe("native static layout command builders", () => {
	const baseConfig = {
		inputPath: "input.mp4",
		outputPath: "chunk.mp4",
		width: 1920,
		height: 1080,
		frameRate: 60,
		bitrate: 8_000_000,
		encodingMode: "fast" as const,
		contentWidth: 1536,
		contentHeight: 864,
		offsetX: 192,
		offsetY: 108,
		backgroundColor: "#101010",
		startSec: 120,
		durationSec: 60,
	};

	it.each([
		["quality", "bicubic"],
		["balanced", "bilinear"],
		["fast", "bilinear"],
	] as const)("uses full-resolution chroma for %s CPU composition", (encodingMode, filter) => {
		const args = buildNativePrecompositedStaticLayoutArgs(
			{ ...baseConfig, encodingMode, staticBackgroundPath: "background.png" },
			"cpu",
		);
		const graph = args[args.indexOf("-filter_complex") + 1];
		expect(graph).toContain(`flags=${filter}+accurate_rnd+full_chroma_int`);
		expect(graph).not.toContain("in_color_matrix=");
		expect(graph).toContain("out_color_matrix=bt709");
	});

	it("builds the primary CUDA overlay layout command", () => {
		const args = buildNativeCudaOverlayStaticLayoutArgs(baseConfig);

		expect(args).toContain("-filter_complex");
		expect(args).toContain(
			"color=c=0x101010:s=1920x1080:r=60:d=60.000,format=nv12,setrange=limited,hwupload_cuda[bg];" +
				"[0:v]scale_cuda=w=1536:h=864:format=nv12:passthrough=0,hwdownload,format=nv12,scale=in_range=auto:out_range=tv:out_color_matrix=bt709:sws_dither=bayer,fps=60,hwupload_cuda[fg];" +
				"[bg][fg]overlay_cuda=192:108:shortest=0:repeatlast=1:eof_action=repeat,trim=duration=60.000,setpts=PTS-STARTPTS[out]",
		);
		expect(args).toContain("h264_nvenc");
		expect(args).toContain("p1");
		expect(args).not.toContain("yuv420p");
		expect(args).toEqual(expect.arrayContaining(["-ss", "120.000", "-t", "60.000"]));
		expect(args).toEqual(expect.arrayContaining([...FFMPEG_BT709_VIDEO_COLOR_ARGS]));
	});

	it("converts full-range canvas pixels and tags native H.264 as BT.709 video range", () => {
		const args = buildNativeVideoExportArgs(
			"h264_videotoolbox",
			{
				width: 1920,
				height: 1080,
				frameRate: 30,
				bitrate: 30_000_000,
				encodingMode: "quality",
			},
			"out.mp4",
		);

		expect(args).toEqual(
			expect.arrayContaining([
				"-vf",
				"vflip,scale=in_range=full:out_range=tv:out_color_matrix=bt709:sws_dither=bayer",
				"-colorspace",
				"bt709",
				"-color_primaries",
				"bt709",
				"-color_trc",
				"bt709",
				"-color_range",
				"tv",
			]),
		);
	});

	it("limits 4K decoder buffering without changing the CPU encoder budget", () => {
		const config = {
			...baseConfig,
			width: 3840,
			height: 2160,
			staticBackgroundPath: "back.png",
		};
		const budget = softwareExportThreads();
		for (const build of [
			buildNativeScalePadStaticLayoutArgs,
			buildNativePrecompositedStaticLayoutArgs,
		]) {
			const args = build(config, "cpu");
			expect(args[args.indexOf("-threads:v") + 1]).toBe(String(Math.min(2, budget.decode)));
			expect(args[args.lastIndexOf("-threads:v") + 1]).toBe(String(budget.encode));
			expect(build(config, "cuda")).not.toContain("-threads:v");
		}
	});

	it("skips only identity CPU padding and preserves matrix, range, fps and duration", () => {
		const full = {
			...baseConfig,
			contentWidth: baseConfig.width,
			contentHeight: baseConfig.height,
			offsetX: 0,
			offsetY: 0,
			untaggedHdYuv: true,
			durationSec: 5,
		};
		const filter = (overrides = {}, backend: "cpu" | "cuda" = "cpu") => {
			const args = buildNativeScalePadStaticLayoutArgs({ ...full, ...overrides }, backend);
			return args[args.indexOf("-vf") + 1];
		};
		expect(filter()).toBe(
			"scale=w=1920:h=1080:in_color_matrix=bt709:in_range=auto:out_range=tv:out_color_matrix=bt709:sws_dither=bayer,fps=60,tpad=stop_mode=clone:stop_duration=5.000,trim=duration=5.000",
		);
		for (const changes of [
			{ contentWidth: 1800 },
			{ contentHeight: 900 },
			{ offsetX: 2 },
			{ offsetY: 2 },
		]) {
			expect(filter(changes)).toContain(",pad=");
		}
		expect(filter({}, "cuda")).toContain(",pad=");
	});

	it("builds the stable CUDA scale plus CPU pad fallback command", () => {
		const args = buildNativeScalePadStaticLayoutArgs(baseConfig);

		expect(args).toEqual(
			expect.arrayContaining([
				"-vf",
				"scale_cuda=w=1536:h=864:format=nv12:passthrough=0,hwdownload,format=nv12,scale=in_range=auto:out_range=tv:out_color_matrix=bt709:sws_dither=bayer,fps=60,pad=w=1920:h=1080:x=192:y=108:color=0x101010",
				"-map",
				"0:v:0",
				"-an",
			]),
		);
		expect(args).toEqual(expect.arrayContaining([...FFMPEG_BT709_VIDEO_COLOR_ARGS]));
	});

	it("renders a flat layout with CPU-only FFmpeg when the hardware encoder is unavailable", () => {
		const args = buildNativeScalePadStaticLayoutArgs({ ...baseConfig, durationSec: 6 }, "cpu");
		expect(args).toContain("libx264");
		expect(args).not.toContain("-hwaccel");
		expect(args).not.toContain("-rc");
		expect(args).toContainEqual(
			expect.stringContaining(
				"fps=60,pad=w=1920:h=1080:x=192:y=108:color=0x101010,tpad=stop_mode=clone:stop_duration=6.000,trim=duration=6.000",
			),
		);
	});

	it("sanitizes unsupported background colors to the safe dark fallback", () => {
		const args = buildNativeScalePadStaticLayoutArgs({
			...baseConfig,
			backgroundColor: "linear-gradient(red, blue)",
		});

		expect(args).toContain(
			"scale_cuda=w=1536:h=864:format=nv12:passthrough=0,hwdownload,format=nv12,scale=in_range=auto:out_range=tv:out_color_matrix=bt709:sws_dither=bayer,fps=60,pad=w=1920:h=1080:x=192:y=108:color=0x101010",
		);
	});

	it("builds a precomposited background command for image wallpaper and shadow", () => {
		const args = buildNativeStaticBackgroundRenderArgs({
			...baseConfig,
			outputPath: "background.png",
			backgroundImagePath: "wallpaper.jpg",
			maskPath: "mask.pgm",
			shadowIntensity: 0.67,
		});
		const filterComplex = args[args.indexOf("-filter_complex") + 1];

		expect(args).toEqual(expect.arrayContaining(["-i", "wallpaper.jpg", "-i", "mask.pgm"]));
		expect(filterComplex).toContain(
			"scale=w=1920:h=1080:force_original_aspect_ratio=increase,crop=w=1920:h=1080",
		);
		expect(filterComplex).toContain("split=3");
		expect(filterComplex).toContain("gblur=sigma=32.16:steps=2");
		expect(filterComplex).toContain("overlay=x=119:y=35:format=auto");
		expect(args).toEqual(expect.arrayContaining(["-frames:v", "1", "background.png"]));
	});

	it("pre-blurs image wallpapers for native fallback static backgrounds", () => {
		const args = buildNativeStaticBackgroundRenderArgs({
			...baseConfig,
			outputPath: "background.png",
			backgroundImagePath: "wallpaper.jpg",
			backgroundBlurPx: 36,
		});
		const filterComplex = args[args.indexOf("-filter_complex") + 1];

		expect(filterComplex).toContain("[bg0]gblur=sigma=36:steps=2[bg_blur]");
		expect(filterComplex).toContain("[bg_blur]format=rgba[out]");
	});

	it("builds a precomposited static layout command with a squircle alpha mask", () => {
		const args = buildNativePrecompositedStaticLayoutArgs({
			...baseConfig,
			staticBackgroundPath: "background.png",
			maskPath: "mask.pgm",
			borderRadius: 12.5,
		});
		const filterComplex = args[args.indexOf("-filter_complex") + 1];

		expect(args).toEqual(expect.arrayContaining(["-i", "background.png", "-i", "mask.pgm"]));
		expect(filterComplex).toContain(
			"scale_cuda=w=1536:h=864:format=nv12:passthrough=0,hwdownload,format=nv12,scale=in_range=auto:out_range=full,fps=60,format=rgba",
		);
		expect(filterComplex).toContain("[fgbase][mask]alphamerge[fg]");
		expect(filterComplex).toContain("overlay=x=192:y=108:format=auto");
		expect(filterComplex).toContain(
			"scale=in_range=full:out_range=tv:out_color_matrix=bt709:sws_dither=bayer,format=yuv420p[out]",
		);
		expect(args).toContain("h264_nvenc");
		expect(args).toEqual(expect.arrayContaining(["-pix_fmt", "yuv420p"]));
		expect(args).toEqual(expect.arrayContaining([...FFMPEG_BT709_VIDEO_COLOR_ARGS]));
	});

	it("renders untagged HD using the browser matrix without a CUDA device", () => {
		const args = buildNativePrecompositedStaticLayoutArgs(
			{
				...baseConfig,
				untaggedHdYuv: true,
				staticBackgroundPath: "background.png",
				maskPath: "mask.pgm",
				borderRadius: 12,
			},
			"cpu",
		);
		expect(args).not.toContain("-hwaccel");
		expect(args).toContain("libx264");
		expect(args).toContain("-crf");
		const filters = args[args.indexOf("-filter_complex") + 1];
		expect(filters).toContain("alphamerge");
		expect(filters).toContain("overlay=");
		expect(filters).toContain("in_color_matrix=bt709");
		expect(filters).not.toContain("scale_cuda");
	});

	it.each([
		[1, 1, 1],
		[2, 9, 0.501],
		[9, 7, 3.5],
		[17, 29, 7.75],
		[48, 23, 500],
		[151, 51, 24.25],
		[55.7, 61.2, 25.625],
	])("matches per-sample polygon coverage for %d x %d radius %d", (w, h, radius) => {
		const width = Math.round(w),
			height = Math.round(h);
		const points = getSquirclePathPoints({ x: 0, y: 0, width, height, radius });
		const expected = Buffer.alloc(width * height);
		// Independent reference: cast one ray from each of the four subpixels.
		function inside(x: number, y: number) {
			let hits = 0;
			let prev = points[points.length - 1];
			for (const p of points) {
				if (
					p.y > y !== prev.y > y &&
					x < ((prev.x - p.x) * (y - p.y)) / (prev.y - p.y) + p.x
				)
					hits++;
				prev = p;
			}
			return hits % 2;
		}
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const count =
					inside(x + 0.25, y + 0.25) +
					inside(x + 0.75, y + 0.25) +
					inside(x + 0.25, y + 0.75) +
					inside(x + 0.75, y + 0.75);
				expected[y * width + x] = Math.round((count / 4) * 255);
			}
		}
		const actual = createNativeSquircleMaskPgmBuffer(w, h, radius);
		expect(actual.subarray(-expected.length).equals(expected)).toBe(true);
	});

	it("creates an opaque PGM mask for square video corners and a partial mask for radius", () => {
		const squareMask = createNativeSquircleMaskPgmBuffer(4, 4, 0);
		expect(squareMask.subarray(squareMask.length - 16)).toEqual(Buffer.alloc(16, 255));

		const roundedMask = createNativeSquircleMaskPgmBuffer(8, 8, 4);
		const header = Buffer.from("P5\n8 8\n255\n", "ascii");
		const pixels = roundedMask.subarray(header.length);
		expect(pixels[0]).toBeLessThan(255);
		expect(pixels[4 * 8 + 4]).toBe(255);
	});

	it("splits long exports into bounded chunks", () => {
		expect(buildNativeStaticLayoutChunks(367.5, 120)).toEqual([
			{ index: 0, startSec: 0, durationSec: 120 },
			{ index: 1, startSec: 120, durationSec: 120 },
			{ index: 2, startSec: 240, durationSec: 120 },
			{ index: 3, startSec: 360, durationSec: 7.5 },
		]);
	});

	it("builds concat args for already encoded chunks", () => {
		expect(buildNativeConcatArgs({ listPath: "chunks.txt", outputPath: "out.mp4" })).toEqual([
			"-y",
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"concat",
			"-safe",
			"0",
			"-i",
			"chunks.txt",
			"-c",
			"copy",
			"-movflags",
			"+faststart",
			"out.mp4",
		]);
	});

	it("detects CUDA OOM as a retryable fast-path failure", () => {
		expect(
			isNativeCudaOutOfMemory(
				"cu->cuMemAlloc(&data, size) failed -> CUDA_ERROR_OUT_OF_MEMORY: out of memory",
			),
		).toBe(true);
		expect(isNativeCudaOutOfMemory("FFmpeg exited with code 1")).toBe(false);
	});
});
