import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";

const result = await build({
	stdin: {
		resolveDir: process.cwd(),
		contents: `
import {RecordingLibraryPanel as Panel} from "./src/components/video-editor/library/RecordingLibraryPanel";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {createElement} from "react";
const root=createRoot(document.getElementById("app"));
const entries=Array.from({length:300},(_,i)=>({name:"clip-"+i,path:"clip-"+i,bytes:15000,recordedAt:1700000000000+i*120000}));
let selected=new Set();
const setSelected=update=>{selected=update(selected);render()};
function render(busy=false){
 root.render(createElement(Panel,{library:{open:true,entries,selected,setSelected,busy,importing:false}}));
}
window.show=i=>{
 selected=new Set(["clip-"+i]);
 const start=performance.now();
 flushSync(()=>render());
 document.body.getBoundingClientRect();
 return performance.now()-start;
};
window.busy=value=>flushSync(()=>render(value));
`,
	},
	bundle: true,
	jsx: "automatic",
	write: false,
	define: { "process.env.NODE_ENV": '"production"' },
	plugins: [
		{
			name: "fixtures",
			setup(b) {
				b.onResolve(
					{ filter: /^(\.\/RecordingThumbnail|@\/contexts\/I18nContext)$/ },
					(args) => ({ path: args.path, namespace: "fixture" }),
				);
				b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
					contents:
						"export const useI18n=()=>({locale:'ar'}),useScopedT=()=>((key,text)=>text||key),RecordingThumbnail=()=>null;",
				}));
			},
		},
	],
});
const browser = await chromium.launch({ channel: "chrome" });
try {
	const page = await browser.newPage();
	await page.setContent('<div id="app"></div>');
	await page.addScriptTag({ content: result.outputFiles[0].text });
	const times = [];
	for (let i = 0; i < 14; i++) times.push(await page.evaluate((i) => window.show(i), i));
	console.log("300 rows, median selection update ms", times.slice(5).sort((a, b) => a - b)[4]);
	const row = (i) => page.locator('[data-recording-path="clip-' + i + '"]');
	const checkbox = (i) => row(i).locator('input[type="checkbox"]');
	const click = (locator) => locator.evaluate((el) => el.click());
	assert(await checkbox(13).isChecked());
	await click(checkbox(10));
	assert(await checkbox(10).isChecked());
	const paths = await row(10).evaluate((el) => {
		const dataTransfer = new DataTransfer();
		el.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer }));
		return JSON.parse(dataTransfer.getData("application/x-recordly-recording"));
	});
	assert.deepEqual(paths, ["clip-10", "clip-13"]);
	await click(row(10).locator('button[title="clip-10"]'));
	assert.equal(await checkbox(10).isChecked(), false);
	assert(await checkbox(13).isChecked());
	await page.evaluate(() => window.busy(true));
	assert(await checkbox(13).isDisabled());
	await page.evaluate(() => window.busy(false));
	assert(await checkbox(13).isEnabled());
	const all = page.locator('input[type="checkbox"]').first();
	await click(all);
	assert.equal(await page.locator("[data-recording-path] input:checked").count(), 300);
	await click(all);
	assert.equal(await page.locator("[data-recording-path] input:checked").count(), 0);
	console.log("Selection, drag and disabled state passed.");
} finally {
	await browser.close();
}
