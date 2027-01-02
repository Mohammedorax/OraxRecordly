// Run from either checkout after npm ci with node <patched checkout>/scripts/benchmark-bulk-removal.mjs.
// Measure the confirmation handler including raw state and folder cleanup, without disk or DOM.
import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
	stdin: {
		contents: `
	export {DashboardDialogs} from "./DashboardDialogs";
	export {useRawLibrary} from "./useRawLibrary";
	`,
		resolveDir: process.cwd() + "/src/components/video-editor/dashboard",
	},
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
	jsx: "automatic",
	plugins: [
		{
			name: "headless",
			setup(builder) {
				builder.onResolve({ filter: /^(react|@\/)/ }, (args) => ({
					path: args.path,
					namespace: "stub",
				}));
				builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: `
	export const useState = a=>[a,fn=>{if(Array.isArray(a)) globalThis.remaining=fn(globalThis.rows)}];
	export const useCallback = f=>f, useEffect=()=>undefined, useScopedT=()=>()=>"",Fragment=null;
	export const Button=null, Dialog=null, DialogContent=null, DialogFooter=null, DialogHeader=null, DialogTitle=null;
	export function jsx(type,props){if(props.variant==="destructive") globalThis.confirmRemoval=props.onClick}
	export const jsxs=jsx;
	`,
				}));
			},
		},
	],
});
const { DashboardDialogs, useRawLibrary } = await import(
	"data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);
Object.defineProperty(globalThis, "localStorage", {
	value: { getItem: () => null, setItem: () => undefined },
});
// biome-ignore lint/correctness/useHookAtTopLevel: The headless fixture uses mocked React hooks.
const { remove } = useRawLibrary(false);
for (const [size, count] of [
	[100, 1],
	[1000, 1000],
	[2500, 2500],
	[5000, 5000],
	[10000, 5000],
]) {
	globalThis.rows = Array.from({ length: size }, (_, i) => ({
		path:
			"C:\\Users\\Synthetic\\Videos\\Recordly\\Cache\\recording-" +
			(1700000000000 + i) +
			".mp4",
	}));
	const paths = globalThis.rows.map((row) => row.path);
	const selected = paths.slice(0, count);
	let pending, folders, selection;
	DashboardDialogs({
		isRaw: true,
		folders: [{ paths: JSON.parse(JSON.stringify(paths)) }],
		selected,
		onDeleteProjects: remove,
		save: (value) => {
			folders = value;
		},
		setSelected: (value) => {
			selection = value;
		},
		setConfirmDelete: () => undefined,
		setSelecting: () => undefined,
		run: (fn) => {
			pending = fn();
		},
	});
	const times = [];
	for (let i = 0; i < 6; i++) {
		const now = performance.now();
		globalThis.confirmRemoval();
		await pending;
		times.push(performance.now() - now);
		assert.equal(selection.length, 0);
		assert.equal(globalThis.remaining.length, size - count);
		assert.equal(folders[0].paths.length, size - count);
	}
	console.log({ size, count, medianMs: times.slice(1).sort((a, b) => a - b)[2] });
}
