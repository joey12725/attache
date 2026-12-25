"""Build captions.srt from the script, the word timings and the timeline."""
import json
T=json.load(open("timeline.json"))["vo"]
f=lambda t:"%02d:%02d:%02d,%03d"%(t//3600,t//60%60,t%60,int(t*1000)%1000)
cues=[]
for k,_ in json.load(open("script.json")):
    W=json.load(open(f"vo/{k}.json"));cur=[]
    for i,w in enumerate(W):
        cur.append(w)
        if i==len(W)-1 or (w[0][-1] in ".?!" and len(cur)>1):
            cues.append([T[k]+cur[0][1],T[k]+min(cur[-1][2],cur[-1][1]+1)+.25," ".join(c[0] for c in cur)]);cur=[]
for a,b in zip(cues,cues[1:]): a[1]=min(a[1],b[0]-.02)
open("build/captions.srt","w").write("\n".join(f"{i+1}\n{f(a)} --> {f(b)}\n{t}\n" for i,(a,b,t) in enumerate(cues)))
