import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const app = spawn(process.env.INSTALLED_APP, ["--remote-debugging-port=19873", "--remote-debugging-address=127.0.0.1"], { stdio:"inherit" });
let browser;
const result = {};
try {
  for(let n=0; n<60 && !browser; n++) {
    try { browser = await chromium.connectOverCDP("http://127.0.0.1:19873", {timeout:2000}); } catch { await wait(1000); }
  }
  if(!browser) throw Error("Installed app did not expose a local test connection");
  const context=browser.contexts()[0];
  const ready=async () => {
    for(let n=0;n<60;n++){
      for(const page of context.pages()) if(await page.evaluate(()=>Boolean(window.electronAPI)).catch(()=>false)) return page;
      await wait(500);
    }
    throw Error("No app window");
  };
  const page=await ready();
  result.screenPermission=await page.evaluate(()=>window.electronAPI.getScreenRecordingPermissionStatus());
  if(process.platform==="darwin" && result.screenPermission.status!=="granted") throw Error("Screen recording requires interactive macOS consent");
  await page.evaluate(async()=>{await window.electronAPI.setRecordingPreferences({systemAudioEnabled:true,microphoneEnabled: navigator.platform.includes("Linux")});await window.electronAPI.showRecordingHud()});
  let hud;
  for(let n=0;n<60&&!hud;n++) {
    for(const p of context.pages()) if(await p.getByRole('button', {name:/^(Record|تسجيل|اختر مصدراً للتسجيل|Choose.*source.*record)/i}).count().catch(()=>0)) { hud=p;break; }
    if(!hud) await wait(500);
  }
  if(!hud) throw Error("Recording controls unavailable: "+JSON.stringify(await Promise.all(context.pages().map(async p=>[p.url(),await p.locator("body").innerText().catch(()=>"")]))));
  const directory=await hud.evaluate(()=>window.electronAPI.getRecordingsDirectory());
  console.log("Recording directory",directory);
  const sources=await hud.evaluate(()=>window.electronAPI.getSources({types:["screen"],thumbnailSize:{width:0,height:0}}));
  if(!sources.length) throw Error("No capturable display");
  await hud.evaluate(source=>window.electronAPI.selectSource(source),sources[0]);
  await hud.getByRole('button',{name:/^(Record|تسجيل)$/i}).click({timeout:20000});
  const stop=hud.getByRole("button",{name:/^(Stop|إيقاف)$/i});
  try { await stop.waitFor({timeout:30000}); } catch (err) {
    for (const p of context.pages()) console.log(p.url(),await p.locator('body').innerText().catch(()=>""));
    console.log("Capture diagnostics",await hud.evaluate(()=>window.electronAPI.getLastNativeCaptureDiagnostics()));
    throw err;
  }
  await wait(15000);
  await stop.click();
  for(let n=0;n<90&&!result.recording;n++){
    for(const p of context.pages()){
      const v=await p.evaluate(()=>window.electronAPI?.getCurrentVideoPath()).catch(()=>null);
      const name=typeof v==="string"?v:v?.path;
      if(name && await fs.stat(name).then(s=>s.size>0).catch(()=>false)) {result.recording=name;break;}
    }
    if(!result.recording && directory?.path){
      const entries=await fs.readdir(directory.path,{recursive:true}).catch(()=>[]);
      const file=entries.find(name=>/\.(mp4|webm|mov)$/i.test(name));
      if(file) result.recording=path.join(directory.path,file);
    }
    if(!result.recording) await wait(500);
  }
  if(!result.recording) throw Error("No finalized recording");
  await fs.copyFile(result.recording,path.join("capture",path.basename(result.recording)));
  for(const name of await fs.readdir(path.dirname(result.recording))) {
    if(name.startsWith(path.parse(result.recording).name+".") && /\.wav$/.test(name)) await fs.copyFile(path.join(path.dirname(result.recording),name),path.join("capture",name));
  }
} finally {
  await fs.mkdir("capture",{recursive:true});
  await fs.writeFile("capture/permission.json",JSON.stringify(result,null,2));
  await browser?.close().catch(()=>{});
  app.kill();
}
