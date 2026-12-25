import sys,time,json,threading
from run_agent import AIAgent
T=lambda:time.time()*1000
def mk(): return AIAgent(base_url="http://127.0.0.1:8199/v1",api_key="x",provider="custom",model="mock-model",quiet_mode=True,platform="cli",stream_delta_callback=lambda d:None)
mode=sys.argv[1]; a=mk()
if mode=="warm":
    a.run_conversation("Why is the sky blue at noon?"); out=[]
    for i in range(20):
        t=T(); r=a.run_conversation(f"Why is the sky blue at noon? {i}"); out.append(T()-t); assert r["final_response"].startswith("Blue"),r
    print("RES",json.dumps(out))
if mode=="int":
    res=[]
    for i in range(10):
        th=threading.Thread(target=lambda:a.run_conversation(f"Describe the SLOW tides {i}")); th.start(); time.sleep(1.5)
        at=T(); m=f"Actually, ACTUALLY describe the harbor SLOW {i}"; a.interrupt(m); th.join(); ret=T(); a.run_conversation(m); res.append(dict(at=at,ret=ret,back=T()))
    print("RES",json.dumps(res))
