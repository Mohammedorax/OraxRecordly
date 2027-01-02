// node scripts/benchmark-region-paint.mjs [path-to-checkout]
// Exercise the actual React paint effects independently of Electron and the toolbar.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { buildSync } from "esbuild";

const root = resolve(process.argv[2] ?? ".");
const src = readFileSync(resolve(root, "src/components/screenshot/ImageEditorWindow.tsx"), "utf8");
function part(start, end) {
	const i = src.indexOf(start);
	const j = src.indexOf(end, i);
	if (i < 0 || j < 0) throw new Error("Missing paint section " + start);
	return src.slice(i, j);
}
const script = buildSync({
	stdin: {
		contents: `
import {createElement,useCallback,useRef,useEffect,useMemo} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {canvasBackingSize,canvasTransform,computeViewport,CROP_HANDLE_SIZE,cropHandleSpots} from './src/components/screenshot/imageEditorGeometry';
${part("function isRegionTool", "\n}")} }
${part("const DELETE_PREVIEW_FILL", ";")};
${part("function paintRegionOverlay", "function cursorStyle")}
function Paint({doc,region,tool,viewportSize,zoom,dpr,pan}){
	const baseCanvasRef=useRef(null), overlayCanvasRef=useRef(null), dragRef=useRef(null);
	const docRef=useRef(doc), regionRef=useRef(region), toolRef=useRef(tool);
	docRef.current=doc;regionRef.current=region;toolRef.current=tool;
	${part("const viewport = useMemo(", "const toolRef = useRef(")}
${part("const paintOverlay = useCallback", "/* ---------------- history")}
return [createElement('canvas',{ref:baseCanvasRef,key:'base',id:'base'}),createElement('canvas',{ref:overlayCanvasRef,key:'overlay',id:'overlay'})]
}
window.make=()=>{const root=createRoot(document.body);return args=>flushSync(()=>root.render(createElement(Paint,args)))}
`,
		loader: "tsx",
		resolveDir: root,
	},
	bundle: true,
	write: false,
	define: { "process.env.NODE_ENV": '"production"' },
}).outputFiles[0].text;
const b = await chromium.launch({ channel: "chrome" });
try {
	const p = await b.newPage();
	await p.addScriptTag({ content: script });
	console.log(
		await p.evaluate(() => {
			const render = window.make();
			const canvas = document.createElement("canvas");
			canvas.width = 3840;
			canvas.height = 2160;
			const ctx = canvas.getContext("2d");
			const g = ctx.createLinearGradient(0, 0, 3840, 2160);
			g.addColorStop(0, "#ccc");
			g.addColorStop(1, "#007");
			ctx.fillStyle = g;
			ctx.fillRect(0, 0, 3840, 2160);
			let base = 0,
				overlay = 0;
			const draw = CanvasRenderingContext2D.prototype.drawImage,
				clear = CanvasRenderingContext2D.prototype.clearRect;
			CanvasRenderingContext2D.prototype.drawImage = function (...args) {
				let result = draw.apply(this, args);
				if (this.canvas.id === "base") {
					base++;
				}
				return result;
			};
			CanvasRenderingContext2D.prototype.clearRect = function (...args) {
				if (this.canvas.id === "overlay") overlay++;
				return clear.apply(this, args);
			};
			const doc = { canvas, width: 3840, height: 2160 };
			let out = [];
			for (const tool of ["crop", "deleteRegion"])
				for (const dpr of [1, 2]) {
					const props = {
						doc,
						viewportSize: { width: 1280, height: 720 },
						zoom: 1 / 3,
						pan: { x: 0, y: 0 },
						tool,
						dpr,
					};
					render({ ...props, region: null });
					const b = document.querySelector("#base").getContext("2d"),
						o = document.querySelector("#overlay").getContext("2d");
					// Force each canvas to finish deferred work. This measures synchronized batches, not FPS.
					const flush = () => {
						b.getImageData(200, 300, 1, 1);
						o.getImageData(200, 300, 1, 1);
					};
					flush();
					const times = [];
					for (let r = 0; r < 4; r++) {
						base = overlay = 0;
						let start = performance.now();
						for (let i = 0; i < 30; i++) {
							render({
								...props,
								region: { x: 30 + i * 10, y: 100 + i * 5, width: 900, height: 500 },
							});
							flush();
						}
						times.push(performance.now() - start);
					}
					out.push({
						tool,
						dpr,
						base,
						overlay,
						medianMs: times.slice(1).sort((a, b) => a - b)[1],
					});
					render({ ...props, region: { x: 960, y: 540, width: 1500, height: 800 } });
					if (
						(o.getImageData(400 * dpr, 270 * dpr, 1, 1).data[3] === 0) !==
						(tool === "crop")
					)
						throw new Error("Unexpected center pixel on selection layer");
				}
			return out;
		}),
	);
} finally {
	await b.close();
}
