import os,time,subprocess,sys,json,statistics as s
Q="Why is the sky blue at noon?"
C={"attache":["node","attache.mjs","once",Q],"hermes":[os.environ.get("HERMES","hermes"),"-z",Q]}
def run(c):
    t=time.time();p=subprocess.Popen(c,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL);o=p.stdout.read();_,st,ru=os.wait4(p.pid,0);assert b"Blue light" in o,o
    return time.time()-t,ru.ru_maxrss/1024,ru.ru_utime+ru.ru_stime
R={k:[] for k in C}
for i in range(12):
    for k in C:
        r=run(C[k]); 
        if i>1:R[k].append(r)
for k,v in R.items(): print(k,"wall med %.3f (%.3f-%.3f) rss med %.0fMB cpu %.2fs"%(s.median(x[0] for x in v),min(x[0] for x in v),max(x[0] for x in v),s.median(x[1] for x in v),s.median(x[2] for x in v)))
json.dump(R,open("cold.json","w"))
