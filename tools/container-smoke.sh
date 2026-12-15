#!/usr/bin/env bash
# Disposable user namespace, internal loopback only, no bind mounts or Docker socket.
set -euo pipefail
umask 077
engine="${CONTAINER_ENGINE:-podman}"
image="localhost/attache-public:check"
name="attache-check-$$-${RANDOM}"
volume="$name-data"
if [ "$engine" = podman ]; then
  podman build --format docker --layers --target runtime --quiet --tag "$image" .
else
  "$engine" build --target runtime --quiet --tag "$image" .
fi
"$engine" volume create "$volume" >/dev/null
cleanup_attache_smoke(){
  "$engine" rm -f "$name" >/dev/null 2>&1 || true
  "$engine" volume rm "$volume" >/dev/null
}
trap cleanup_attache_smoke EXIT
"$engine" run --detach --read-only --network none --security-opt no-new-privileges --cap-drop ALL --volume "$volume:/data" --name "$name" "$image" >/dev/null
probe_attache_smoke(){
  "$engine" exec -i "$name" node --input-type=module <<'JS'
import {readFileSync,existsSync,statSync} from "node:fs"
import assert from "node:assert/strict"
import {setTimeout as pause} from "node:timers/promises"
const started=performance.now()
const base="http://127.0.0.1:7437"
assert.ok(process.getuid()>0)
for(const path of [".private",".state","bench","runs",".env"])assert.ok(!existsSync(path))
while(performance.now()-started<20_000){
  const res=await fetch(base+"/ready").catch(()=>null)
  if(res?.ok)break
  await pause(100)
}
const ready=await (await fetch(base+"/ready")).json()
assert.deepEqual(ready,{ok:true,gaps:[],mode:"fixture",accepting:true})
const path=process.env.ATTACHE_DEVICE_FILE
assert.equal(statSync(path).mode&0o077,0)
const headers={authorization:"Bearer "+readFileSync(path,"utf8").trim(),"content-type":"application/json"}
const post=(text,auth=headers)=>fetch(base+"/v1/jobs",{method:"POST",headers:auth,body:JSON.stringify({id:"replay",session:"warm",text})})
const text="how many qts is 1.5l + 1 gallon?"
assert.equal((await post(text,{})).status,403)
const first=await (await post(text)).json()
assert.match(first.id,/^[0-9a-f]{32}$/)
assert.equal((await post("different scope")).status,409)
let result
for(let i=0;i<80;i++){
  result=await (await fetch(base+"/v1/jobs/"+first.id,{headers})).json()
  if(result.state==="done")break
  await pause(50)
}
assert.equal(result.state,"done")
assert.match(result.text,/5\.59/)
assert.equal(result.events.filter(x=>x.type==="text").length,1)
console.log("Verified readiness, auth and one result in",Math.round(performance.now()-started),"ms")
JS
}
probe_attache_smoke
node --input-type=module -e 'import {pdf} from "./test/fixtures/pages.ts";process.stdout.write(pdf(["Fabric","scan"]))' |
  "$engine" exec -i "$name" node --input-type=module -e '
    import {readFileSync} from "node:fs"
    import assert from "node:assert/strict"
    import {readDocuments} from "./src/delivery/pdf.ts"
    const result=await readDocuments([{name:"sample.pdf",bytes:readFileSync(0),type:"application/pdf"}],"Extract all text.",AbortSignal.timeout(15000))
    assert.match(result.gap,/couldn.t read page 2/)
    assert.match(result.files[0].bytes.toString(),/Fabric/)
    console.log("Verified PDF parsing and the explicit scan gap without a Codex connection.")
  '
start=$(date +%s%3N)
"$engine" restart --time 25 "$name" >/dev/null
probe_attache_smoke
elapsed=$(($(date +%s%3N)-start))
test "$elapsed" -lt 30000
echo "Verified restart and receipt replay in $elapsed ms."
"$engine" exec "$name" node tools/ready.ts
"$engine" exec "$name" test -x /opt/attache/bin/attache-input
"$engine" exec "$name" test -x /opt/attache/bin/attache-pi
"$engine" exec --env ATTACHE_EXAMPLE_FILE=/data/unbound.json "$name" node tools/site-example.ts --full
"$engine" exec --env ATTACHE_SITE_FILE=/data/unbound.json "$name" node src/service.ts --validate
if "$engine" exec --env ATTACHE_SITE_FILE=/data/unbound.json "$name" node tools/ready.ts; then
  echo "Fixture unexpectedly passed connected readiness." >&2
  exit 1
fi
"$engine" exec "$name" node tools/replay.ts
"$engine" exec "$name" node tools/replay.ts --daily
"$engine" exec "$name" node tools/demo.ts
"$engine" exec "$name" node tools/morning.ts
"$engine" exec -i "$name" node --input-type=module <<'JS'
import {readFileSync} from "node:fs"
import {join} from "node:path"
import assert from "node:assert/strict"
const player=readFileSync(join(process.env.ATTACHE_DEMO_DIR,"morning-mobile.html"),"utf8")
// Recordings are optional and none ship; without one the player shows captions.
if(player.includes("data:audio/mp4;base64,"))assert.equal((player.match(/data-sample="/g)??[]).length,8)
assert.ok(Buffer.byteLength(player)<8_000_000)
console.log("Verified a single-file show without video tools.")
JS
"$engine" stop --time 25 "$name" >/dev/null
test "$("$engine" inspect --format '{{.State.ExitCode}}' "$name")" = 0
