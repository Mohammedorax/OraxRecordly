import {spawn,execFileSync} from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import {chromium} from "playwright";
import ffmpeg from "ffmpeg-static";
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"recordly-diag-"));
const input=path.join(tmp,"input.mp4"),output=path.join(tmp,"output.mp4");
execFileSync(ffmpeg,["-v","error","-f","lavfi","-i","testsrc2=size=1280x720:rate=24","-f","lavfi","-i","sine","-t","4","-c:v","libx264","-c:a","aac",input]);
const app=spawn(process.env.INSTALLED_APP,["--remote-debugging-port=19874","--remote-debugging-address=127.0.0.1"],{stdio:"inherit",env:{...process.env,ELECTRON_ENABLE_LOGGING:"1",RECORDLY_SMOKE_EXPORT:"1",RECORDLY_SMOKE_EXPORT_INPUT:input,RECORDLY_SMOKE_EXPORT_OUTPUT:output,RECORDLY_SMOKE_EXPORT_QUALITY:"source"}});
const wait=ms=>new Promise(r=>setTimeout(r,ms));let browser;
try{
 for(let i=0;i<45&&!browser;i++){try{browser=await chromium.connectOverCDP("http://127.0.0.1:19874",{timeout:1500})}catch{await wait(700)}}
 if(!browser)throw Error("App failed to launch");
 for(const p of browser.contexts()[0].pages()){p.on("console",m=>console.log("console",m.text()));p.on("pageerror",e=>console.error("pageerror",e.message));}
 for(let i=0;i<8;i++){
  await wait(5000);
  for(const p of browser.contexts()[0].pages()) console.log("PAGE",p.url(),await p.evaluate(()=>({body:document.body.innerText.slice(-1300),bridge:!!window.electronAPI,media:[...document.querySelectorAll("video")].map(v=>[v.src,v.readyState,v.error?.message])})).catch(e=>e.message));
  if(fs.existsSync(output+".report.json")){console.log(fs.readFileSync(output+".report.json","utf8"));break}
 }
}finally{await browser?.close().catch(()=>{});app.kill()}
