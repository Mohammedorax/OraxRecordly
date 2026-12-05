import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const app = spawn(process.env.INSTALLED_APP, [...(process.env.QA_SOFTWARE_GPU ? ["--disable-gpu"] : []), "--remote-debugging-port=19873", "--remote-debugging-address=127.0.0.1"], { stdio:"inherit" });
let browser;
const result = {};
try {
  for(let n=0; n<60 && !browser; n++) {
    try { browser = await chromium.connectOverCDP("http://127.0.0.1:19873", {timeout:2000}); } catch { await wait(1000); }
  }
  if(!browser) throw Error("Installed app did not expose a local test connection");
  const context=browser.contexts()[0];
  context.on("dialog", async dialog=>{ console.error("App dialog",dialog.type(),dialog.message()); await dialog.dismiss(); });
  context.on("weberror", e=>console.error("Renderer error",e.error()));
  context.on("console", msg=>{ if(msg.type()==="error" || msg.type()==="warning") console.error(msg.text()) });
  const ready=async () => {
    for(let n=0;n<60;n++){
      for(const page of context.pages()) { const type=new URL(page.url()).searchParams.get("windowType"); if ((type==="hud-overlay" || type==="editor") && await page.evaluate(()=>Boolean(window.electronAPI)).catch(()=>false)) return page; }
      await wait(500);
    }
    throw Error("No app window");
  };
  const page=await ready();
  result.screenPermission=await page.evaluate(()=>window.electronAPI.getScreenRecordingPermissionStatus());
  console.log("Screen permission",result.screenPermission);
  if(process.platform==="darwin" && result.screenPermission.status!=="granted") throw Error("Screen recording requires interactive macOS consent");
  await page.evaluate(async()=>{await window.electronAPI.setRecordingPreferences({systemAudioEnabled:true,microphoneEnabled: navigator.platform.includes("Linux")});if(navigator.platform.includes("Linux")) await window.electronAPI.setCountdownDelay(0);if(new URL(location.href).searchParams.get("windowType")==="editor") await window.electronAPI.showRecordingHud()});
  // A compositor-free X11 desktop may replace the transparent HUD after its
  // 1.2 s frame probe and 4 s presentation deadline.
  if(process.platform === "linux") await wait(6500);
  let hud;
  for(let n=0;n<60&&!hud;n++) {
    for(const p of context.pages()) if(await p.getByRole('button', {name:/^(Record|تسجيل|اختر مصدراً للتسجيل|Choose.*source.*record)/i}).count().catch(()=>0)) { hud=p;break; }
    if(!hud) await wait(500);
  }
  if(!hud) throw Error("Recording controls unavailable: "+JSON.stringify(await Promise.all(context.pages().map(async p=>[p.url(),await p.locator("body").innerText().catch(()=>"")]))));
  await hud.reload({waitUntil:"domcontentloaded"});
  await hud.waitForFunction(()=>!!window.electronAPI);
  await wait(1500);
  if(process.env.QA_PROBE_MICROPHONE) {
    result.microphone=await hud.evaluate(async()=>{
      const inputs=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==="audioinput");
      try {
        const stream=await navigator.mediaDevices.getUserMedia({audio:true});
        const track=stream.getAudioTracks()[0];
        const details={granted:!!track,device:track?.label,inputs:inputs.map(d=>d.label)};
        stream.getTracks().forEach(t=>t.stop());
        return details;
      } catch(e) {
        return {granted:false,name:e.name,message:e.message,inputs:inputs.map(d=>d.label)};
      }
    });
    console.log("Microphone permission probe", result.microphone);
  }
  const directory=await hud.evaluate(()=>window.electronAPI.getRecordingsDirectory());
  console.log("Recording directory",directory);
  const previousFiles = new Set(await fs.readdir(directory.path,{recursive:true}).catch(() => []));
  const windowName = process.env.QA_CAPTURE_WINDOW;
  const sources = await hud.evaluate(kind => window.electronAPI.getSources({
    types: [kind], thumbnailSize: {width: 0, height: 0}
  }), windowName ? "window" : "screen");
  const source = windowName ? sources.find(item => item.name === windowName || item.name.endsWith(" — " + windowName)) : sources[0];
  if (!source) throw Error("Requested calibration source unavailable: " + JSON.stringify(sources.map(s => s.name)));
  await hud.evaluate(source=>window.electronAPI.selectSource(source),source);
  if(process.platform==="win32" || process.platform==="darwin") {
    const started=await hud.evaluate(source=>window.electronAPI.startNativeScreenRecording(source,{capturesSystemAudio:true,capturesMicrophone:false}),source);
    console.log("Native recorder start",started);
    if(!started?.success) throw Error(JSON.stringify(started));
    if (process.platform === "darwin" && process.env.QA_LIVE_REFERENCE) {
      await fs.writeFile(process.env.QA_PLAY_SIGNAL, "");
      const deadline = Date.now() + 340000;
      while (Date.now() < deadline) {
        if (await fs.access(process.env.QA_PLAY_DONE).then(() => true, () => false)) break;
        await wait(250);
      }
      await fs.access(process.env.QA_PLAY_DONE);
    } else await wait(15000);
    const stopped=await hud.evaluate(()=>window.electronAPI.stopNativeScreenRecording());
    console.log("Native recorder stop",stopped);
    if(!stopped?.success) throw Error(JSON.stringify(stopped));
  } else {
    const trigger=hud.getByRole('button',{name:/^(Record|تسجيل)$/i});
    await trigger.focus();
    await trigger.press("Enter");
    const stop=hud.getByRole("button",{name:/^(Stop|إيقاف)$/i});
    try {
      await stop.waitFor({timeout:30000});
    } catch(error) {
      for (const target of context.pages()) {
        const body=await target.locator("body").innerText({timeout:1500}).catch(()=>"");
        console.error("Window after record action", target.url(),body,
          await target.locator("button").evaluateAll(buttons=>buttons.map(b=>[b.getAttribute("aria-label"),b.getAttribute("title"),b.disabled])));
        await target.screenshot({path:"capture/controls.png",timeout:3000}).catch(()=>{});
      }
      throw error;
    }
    if(process.env.QA_LIVE_REFERENCE) {
      const player=spawn("ffplay",["-v","error","-autoexit","-fs",process.env.QA_LIVE_REFERENCE],{stdio:"inherit"});
      const status=await new Promise((resolve,reject)=>{player.once("error",reject);player.once("exit",resolve);});
      if(status!==0) throw Error("Reference presentation failed: "+status);
    } else await wait(15000);
    await stop.evaluate(button=>button.click());
  }
  for(let n=0;n<60&&!result.recording;n++) {
    const entries=await fs.readdir(directory.path,{recursive:true}).catch(()=>[]);
    if(n%10===0) console.log("Recording files",entries);
    const file=entries.find(name=>!previousFiles.has(name) && /\.(mp4|webm|mov)$/i.test(name));
    if(file) {
      const candidate=path.join(directory.path,file);
      const first=await fs.stat(candidate);
      await wait(1000);
      if(first.size>1024 && first.size===(await fs.stat(candidate)).size) result.recording=candidate;
    }
    if(!result.recording) await wait(500);
  }
  if(!result.recording) throw Error("No finalized recording");
  await fs.copyFile(result.recording,path.join("capture",path.basename(result.recording)));
  for(const name of await fs.readdir(path.dirname(result.recording))) {
    if(name!==path.basename(result.recording) && name.startsWith(path.parse(result.recording).name+".")) await fs.copyFile(path.join(path.dirname(result.recording),name),path.join("capture",name));
  }
  if(process.env.QA_SAVE_RECORDING_PROJECT === "1") {
    let editor;
    for(let attempt=0;attempt<60 && !editor;attempt++) {
      editor=context.pages().find(target=>new URL(target.url()).searchParams.get("windowType")==="editor");
      if(!editor) await wait(500);
    }
    if(!editor) throw Error("No editor after stopping the real recording: "+JSON.stringify(context.pages().map(p=>p.url())));
    await editor.waitForFunction(()=>[...document.querySelectorAll("video")].some(v=>Number.isFinite(v.duration)&&v.duration>290),{},{timeout:60000});
    const session=await editor.evaluate(()=>window.electronAPI.getCurrentRecordingSession());
    result.hideOverlayCursorByDefault=session?.session?.hideOverlayCursorByDefault ?? null;
    await editor.keyboard.press("Control+s");
    for(let attempt=0;attempt<60 && !result.project;attempt++) {
      const current=await editor.evaluate(()=>window.electronAPI.loadCurrentProjectFile());
      if(current?.success && current.path) {
        result.project=current.path;
        result.savedShowCursor=current.project.editor?.showCursor ?? null;
        if(result.hideOverlayCursorByDefault === true && result.savedShowCursor !== false)
          throw Error("The saved project changed the recording cursor preference");

        console.log("Saved actual project",current.path,"recorded cursor preference",current.project.editor?.showCursor);
      } else await wait(500);
    }
    if(!result.project) throw Error("The editor did not save its recording project");
  }
} finally {
  await fs.mkdir("capture",{recursive:true});
  await fs.writeFile("capture/permission.json",JSON.stringify(result,null,2));
  app.kill();
  await Promise.race([new Promise(resolve=>app.once("exit",resolve)), wait(2000)]);
  if(app.exitCode===null && app.signalCode===null) app.kill("SIGKILL");
  await Promise.race([browser?.close().catch(()=>{}),wait(2000)]);

}
