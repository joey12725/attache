// Mock OpenAI-compatible model. Logs arrival/abort with epoch ms. Prompt containing SLOW streams for 20s.
import http from "node:http"; import fs from "node:fs"
const log=process.argv[2]; const now=()=>performance.timeOrigin+performance.now()
const w=o=>fs.appendFileSync(log,JSON.stringify(o)+"\n")
let n=0
http.createServer((q,r)=>{ let b="";const at=now();q.on("data",d=>b+=d);q.on("end",async()=>{
 if(!q.url.includes("chat/completions")){w({ev:"other",url:q.url,at});r.writeHead(200,{"content-type":"application/json"});return r.end(JSON.stringify({object:"list",data:[{id:"mock-model",object:"model",context_length:200000}]}))}
 const j=JSON.parse(b),id=++n,last=j.messages.at(-1),lt=typeof last.content==="string"?last.content:JSON.stringify(last.content)
 w({ev:"req",id,at,bytes:b.length,stream:!!j.stream,last:lt.slice(0,160)}); fs.writeFileSync(log+"."+id+".json",b)
 const slow=/SLOW/.test(lt)&&!/ACTUALLY/.test(lt); let closed=false
 r.on("close",()=>{closed=true;w({ev:r.writableEnded?"done":"abort",id,at:now()})})
 const ch=(d,f=null)=>({id:"c"+id,object:"chat.completion.chunk",created:1,model:j.model,choices:[{index:0,delta:d,finish_reason:f}]})
 if(!j.stream){r.writeHead(200,{"content-type":"application/json"});return r.end(JSON.stringify({id:"c",object:"chat.completion",created:1,model:j.model,choices:[{index:0,message:{role:"assistant",content:"Blue light scatters more."},finish_reason:"stop"}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}))}
 r.writeHead(200,{"content-type":"text/event-stream"}); const s=o=>r.write("data: "+(typeof o==="string"?o:JSON.stringify(o))+"\n\n")
 s(ch({role:"assistant",content:""}))
 if(slow){for(let i=0;i<400&&!closed;i++){s(ch({content:"word "}));await new Promise(z=>setTimeout(z,50))}}
 else for(const t of ["Blue light ","scatters ","more."])s(ch({content:t}))
 if(closed)return; s(ch({},"stop")); s({...ch({}),choices:[],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}); s("[DONE]"); r.end()
})}).listen(8199,"127.0.0.1",()=>console.log("up"))
