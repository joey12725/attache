import { fixture } from "../../../src/fixture/app.ts"
import { Compatible } from "../../../src/providers/openai.ts"
import { Http } from "../../../src/adapters/http.ts"
import { mkdtempSync, rmSync } from "node:fs"; import { join } from "node:path"; import { tmpdir } from "node:os"
const T=()=>performance.timeOrigin+performance.now()
const mode=process.argv[2]
const root=mkdtempSync(join(tmpdir(),"att-")); const lab=fixture(root,{})
const real=new Compatible(new Http("http://127.0.0.1:8199/v1"))
;lab.provider.stream=real.stream.bind(real)
const {app,world}=lab
const ask=(t)=>app.receive(world.turn(t))
if(mode==="once"){const r=await ask(process.argv[3]);console.log(r.outcome?.text)}
if(mode==="warm"){await ask("Why is the sky blue at noon?");const out=[];for(let i=0;i<20;i++){const a=T();const r=await ask("Why is the sky blue at noon? "+i);if(!r.outcome?.text.startsWith("Blue"))throw Error(r.outcome?.text);out.push(T()-a)}console.log(JSON.stringify(out))}
if(mode==="fast"){const out=[];for(let i=0;i<20;i++){const a=T();const r=await ask("How many quarts is 1.5 liters plus one gallon?");out.push(T()-a);if(i==0)console.log(r.outcome?.text)}console.log(JSON.stringify(out))}
if(mode==="int"){const res=[];for(let i=0;i<10;i++){const first=world.turn("Describe the SLOW tides "+i);const p=ask0(first);await new Promise(z=>setTimeout(z,1500));const at=T();
  const c=world.turn("Actually, ACTUALLY describe the harbor SLOW "+i,{thread:first.thread});await app.receive(c);await p.catch(()=>{});res.push({at,back:T()})}console.log(JSON.stringify(res))}
function ask0(t){return app.receive(t)}
await app.drain?.(); lab.close(); rmSync(root,{recursive:true,force:true}); process.exit(0)
