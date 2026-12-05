import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "esbuild";
import { chromium } from "playwright";

const out = path.resolve("qa-audio-output");
const fixture = JSON.parse(fs.readFileSync(path.join(out, "fixture.json"), "utf8"));
const binary = process.env.INSTALLED_APP;
assert(binary && fs.existsSync(binary), "Installed application executable required");
const profile = path.join(fixture.root, "profile");
async function runApp(label, extraArgs, env, callback) {
  const fd = fs.openSync(path.join(out, label + ".log"), "w");
  const app = spawn(binary, ["--user-data-dir=" + profile, ...extraArgs], {
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", ...env },
    stdio: ["ignore", fd, fd],
  });
  try {
    return await callback(app);
  } finally {
    app.kill();
    for (let i = 0; i < 100 && app.exitCode === null && app.signalCode === null; i++) await sleep(100);
    if (app.exitCode === null && app.signalCode === null) app.kill("SIGKILL");
    fs.closeSync(fd);
  }
}
const bundle = await build({entryPoints:["src/components/video-editor/audio/audioRegionEditing.ts"], bundle:true,write:false,format:"esm",platform:"node"});
const {changeAudioRegionSpan, splitAudioRegion} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const original = {id:"audio-1",audioPath:fixture.tones,startMs:0,endMs:6000,sourceStartMs:0,sourceDurationMs:6000,volume:1,normalize:false,trackIndex:0};
const leftTrim = changeAudioRegionSpan(original,1000,6000);
const [left, remainder] = splitAudioRegion(leftTrim,2000,"audio-2");
const [, tail] = splitAudioRegion(remainder,4000,"audio-3");
const right = changeAudioRegionSpan(changeAudioRegionSpan(tail,4000,5500),3000,4500);
const edited = [left,right];
const spans = regions => regions.map(({startMs,endMs,sourceStartMs})=>[startMs,endMs,sourceStartMs]);
assert.deepEqual(spans(edited),[[1000,2000,1000],[3000,4500,4000]]);
const result = await runApp("editor", ["--remote-debugging-address=127.0.0.1","--remote-debugging-port=19893"], {}, async app => {
  let browser;
  for (let i=0; i<120 && !browser; i++) {
    assert.equal(app.exitCode,null);
    try { browser = await chromium.connectOverCDP("http://127.0.0.1:19893",{timeout:1000}); }
    catch {await sleep(500);}
  }
  assert(browser,"Installed Electron CDP port unavailable");
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? await context.waitForEvent("page");
  await page.waitForFunction(()=>!!window.electronAPI?.createProjectFile);
  // Hosted Windows/macOS point RUNNER_TEMP outside Electron's application temp.
  // Store the fixtures in the installed app's own user-selected recordings root.
  const recordings = await page.evaluate(() => window.electronAPI.getRecordingsDirectory());
  assert(recordings.success && recordings.path);
  fs.mkdirSync(recordings.path,{recursive:true});
  const imported = fs.mkdtempSync(path.join(recordings.path,"qa-audio-import-"));
  for (const key of ["tones","speech","video"]) {
    const dest=path.join(imported,path.basename(fixture[key]));
    fs.copyFileSync(fixture[key],dest);
    fixture[key]=dest;
  }
  original.audioPath=fixture.tones;
  for (const region of edited) region.audioPath=fixture.tones;
  fixture.root=imported;
  fs.writeFileSync(path.join(out,"fixture.json"),JSON.stringify(fixture,null,2));
  return await page.evaluate(async ({fixture, original,edited})=>{
    const api=window.electronAPI;
    const must = (r) => { if (!r?.success) throw Error(JSON.stringify(r)); return r; };
    const project={version:2,videoPath:fixture.video,editor:{audioRegions:[original],wallpaper:"#303030",showCursor:false,padding:0,borderRadius:0,backgroundBlur:0,shadowIntensity:0}};
    const created=must(await api.createProjectFile(project));
    project.projectId=created.projectId;
    project.editor.audioRegions=edited;
    const saved=must(await api.saveProjectFile(project,"Edited audio",created.path));
    const opened=must(await api.loadCurrentProjectFile());
    const enhanced=must(await api.enhanceSpeechAudio(fixture.speech));
    const reused=must(await api.enhanceSpeechAudio(fixture.speech));
    return {path:saved.path,regions:opened.project.editor.audioRegions,enhanced:enhanced.path,reused:reused.path};
  },{fixture,original,edited});
});
assert.deepEqual(spans(result.regions),spans(edited));
assert.equal(result.enhanced,result.reused);
assert.notEqual(result.enhanced,fixture.speech);
const enhancedCopy=path.join(out,"enhanced.flac");
fs.copyFileSync(result.enhanced,enhancedCopy);
fs.copyFileSync(result.path,path.join(out,"edited.recordly"));
fs.writeFileSync(path.join(out,"package-test.json"),JSON.stringify({...result,enhancedCopy},null,2));
const output=path.join(fixture.root,"edited-output.mp4");
const report=output+".report.json";
await runApp("export", [], {
  RECORDLY_SMOKE_EXPORT:"1", RECORDLY_SMOKE_EXPORT_INPUT:fixture.video, RECORDLY_SMOKE_EXPORT_PROJECT:result.path,
  RECORDLY_SMOKE_EXPORT_OUTPUT:output, RECORDLY_SMOKE_EXPORT_USE_NATIVE:"1", RECORDLY_SMOKE_EXPORT_QUALITY:"source", RECORDLY_SMOKE_EXPORT_FPS:"24",
}, async app => {
  for (let i=0;i<600 && !fs.existsSync(report);i++) {assert.equal(app.exitCode,null); await sleep(500);}
  fs.copyFileSync(report,path.join(out,"export-report.json"));
  const status=JSON.parse(fs.readFileSync(report,"utf8"));
  assert(status.success,JSON.stringify(status));
  fs.copyFileSync(output,path.join(out,"output.mp4"));
});
