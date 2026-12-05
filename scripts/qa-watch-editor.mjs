import { chromium } from "playwright";
import { setTimeout as wait } from "node:timers/promises";

let browser;
for (let attempt = 0; attempt < 90 && !browser; attempt++) {
  try {
    browser = await chromium.connectOverCDP("http://127.0.0.1:19874", { timeout: 2000 });
  } catch {
    await wait(1000);
  }
}
if (!browser) throw Error("Editor did not expose local debug connection");
const context = browser.contexts()[0];
context.on("console", message => console.log(message.type(), message.text()));
context.on("weberror", error => console.error(error.error()));
while (browser.isConnected()) {
  for (const page of context.pages()) {
    const body = await page.locator("body").innerText({timeout: 1000}).catch(() => "");
    console.log(new Date().toISOString(), body.slice(-2200));
  }
  await wait(30000);
}
