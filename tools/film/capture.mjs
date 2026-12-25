import {createRequire} from "module";const {chromium}=createRequire(import.meta.url)("playwright-core")
const o="build",demo=new URL("../../runs/demo",import.meta.url).pathname;const b=await chromium.launch({executablePath:process.env.CHROMIUM||undefined});const p=await b.newPage({viewport:{width:1280,height:720},deviceScaleFactor:1.5});await p.goto(`file://${demo}/morning.html`);await p.waitForTimeout(1500)
for(let i=0;i<4;i++){await p.screenshot({path:`${o}/m${i}.png`});await p.keyboard.press("ArrowRight");await p.waitForTimeout(1500)}
const q=await b.newPage({viewport:{width:900,height:1100},deviceScaleFactor:1.5});await q.goto(`file://${demo}/sunday.html`);await q.waitForTimeout(800);await q.screenshot({path:`${o}/sunday.png`});await b.close()
