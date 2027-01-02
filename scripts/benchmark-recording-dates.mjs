// Run node <patched checkout>/scripts/benchmark-recording-dates.mjs from either checkout.
// Execute the panel in Chrome with hooks and JSX stubbed. Excludes DOM and file I/O.
import { build } from "esbuild";
import { chromium } from "playwright";

const result = await build({
	entryPoints: ["src/components/video-editor/library/RecordingLibraryPanel.tsx"],
	bundle: true,
	write: false,
	globalName: "panel",
	jsx: "automatic",
	plugins: [
		{
			name: "headless",
			setup(builder) {
				builder.onResolve(
					{
						filter: /^(react|@heroui|@\/components|@\/contexts|@\/lib|\.\/RecordingThumbnail)/,
					},
					(args) => ({ path: args.path, namespace: "stub" }),
				);
				builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: `
	export const memo=f=>f,useState=v=>[v],useEffect=()=>{},useRef=()=>({}),useI18n=()=>({locale:globalThis.locale}),useScopedT=()=>()=>'',cn=()=>'';
	export const Checkbox={},Dropdown={},Button={},Label={},SearchField={},ArrowCounterClockwise={},DotsThree={},FilmStrip={},FolderOpen={},Plus={},Trash={},X={},RecordingThumbnail={};
	export function jsx(el,props){if(props?.className==='mt-1 block text-[11px] text-muted-foreground')globalThis.labels.push(props.children[0])}
	export const jsxs=jsx;
	`,
				}));
			},
		},
	],
});
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
	const page = await browser.newPage();
	await page.addScriptTag({ content: result.outputFiles[0].text });
	const client = await page.context().newCDPSession(page);
	for (const timeZone of ["America/New_York", "Asia/Riyadh"]) {
		await client.send("Emulation.setTimezoneOverride", { timezoneId: timeZone });
		for (const locale of ["ar", "en-US"]) {
			for (const size of [48, 1000, 3000]) {
				const median = await page.evaluate(
					({ locale, size }) => {
						globalThis.locale = locale;
						const entries = Array.from({ length: size }, (_, i) => ({
							name: "clip-" + i,
							path: "path-" + i,
							bytes: 15000,
							createdAt: 1710053400000 + i * 60000,
							recordedAt: i % 2 ? 1730611800000 + i * 60000 : undefined,
						}));
						const library = { entries, open: true, selected: new Set() };
						const times = [];
						for (let round = 0; round < 6; round++) {
							globalThis.labels = [];
							library.selected = new Set([entries[round].path]);
							const now = performance.now();
							globalThis.panel.RecordingLibraryPanel({ library });
							times.push(performance.now() - now);
						}
						const reference = new Intl.DateTimeFormat(locale, {
							year: "numeric",
							month: "short",
							day: "numeric",
							hour: "2-digit",
							minute: "2-digit",
							numberingSystem: "latn",
						});
						if (
							globalThis.labels.length !== size ||
							entries.some(
								(entry, i) =>
									reference.format(entry.recordedAt ?? entry.createdAt) !==
									globalThis.labels[i],
							)
						)
							throw Error("Incorrect date label");
						return times.slice(1).sort((a, b) => a - b)[2];
					},
					{ locale, size },
				);
				console.log(timeZone, locale, size, median);
			}
		}
	}
} finally {
	await browser.close();
}
