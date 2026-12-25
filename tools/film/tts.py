import json,urllib.request,base64,sys,concurrent.futures as cf,os
K=os.environ["ELEVENLABS_API_KEY"]; V=sys.argv[1]; M=sys.argv[2]; only=sys.argv[3:]
L=json.load(open("script.json"))
def go(i):
    n,t=L[i]
    b={"text":t,"model_id":M,"seed":7,"voice_settings":{"stability":0.45 if M!="eleven_v3" else 0.5,"similarity_boost":0.8,"style":0.35,"use_speaker_boost":True,"speed":1.04}}
    if M!="eleven_v3":
        if i: b["previous_text"]=L[i-1][1]
        if i+1<len(L): b["next_text"]=L[i+1][1]
    r=urllib.request.Request(f"https://api.elevenlabs.io/v1/text-to-speech/{V}/with-timestamps?output_format=mp3_44100_128",json.dumps(b).encode(),{"xi-api-key":K,"content-type":"application/json"})
    try: j=json.load(urllib.request.urlopen(r,timeout=90))
    except urllib.error.HTTPError as e: return n,e.code,e.read()[:300]
    open(f"vo/{n}.mp3","wb").write(base64.b64decode(j["audio_base64"])); a=j["alignment"]
    words=[];w=None
    for c,s,e in zip(a["characters"],a["character_start_times_seconds"],a["character_end_times_seconds"]):
        if c.isspace(): w=None;continue
        if w is None: w=[c,s,e];words.append(w)
        else: w[0]+=c;w[2]=e
    json.dump(words,open(f"vo/{n}.json","w"),ensure_ascii=False); return n,round(words[0][1],2),round(words[-1][2],2)
with cf.ThreadPoolExecutor(3) as p:
    for r in p.map(go,[i for i in range(len(L)) if not only or L[i][0] in only]): print(*r)
