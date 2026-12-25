import numpy as np, json, subprocess, sys
from scipy.signal import butter,sosfilt,fftconvolve
from scipy.io import wavfile
SR=44100; TL=json.load(open("timeline.json")); B=60/TL["bpm"]; BAR=4*B; S16=B/4; N=int((TL["end"]+.4)*SR); R=np.random.default_rng(4)
bus={k:np.zeros((N,2)) for k in("kick","bass","acid","keys","perc","fx")}
def add(b,t,x,g=1,pan=0):
    i=int(t*SR); 
    if i>=N or i<0:return
    x=x[:N-i]; l,r=np.cos((pan+1)*np.pi/4)*1.414,np.sin((pan+1)*np.pi/4)*1.414
    if x.ndim==1: bus[b][i:i+len(x),0]+=x*g*l; bus[b][i:i+len(x),1]+=x*g*r
    else: bus[b][i:i+len(x)]+=x*g
T=lambda d:np.arange(int(d*SR))/SR
f=lambda m:440*2**((m-69)/12)
def flt(x,kind,fc,o=2): return sosfilt(butter(o,np.array(fc)/(SR/2),kind,output="sos"),x,axis=0)
def noise(d): return R.standard_normal(int(d*SR))
t=T(.34); KICK=np.tanh(2.2*np.sin(2*np.pi*(47*t+ (150/38)*(1-np.exp(-38*t))))*np.exp(-7.5*t))+.25*flt(noise(.34),"high",3000)*np.exp(-300*t)
def clap():
    x=noise(.22);t=T(.22);e=sum(np.where(t>=d,np.exp(-(t-d)*(90 if d<.02 else 22)),0) for d in(0,.01,.021));return flt(x,"band",[900,4200])*e*.6
CLAP=clap(); hat=lambda d,k:flt(noise(d),"high",8000)*np.exp(-k*T(d))
CH=hat(.06,75);OH=hat(.2,16);SH=flt(noise(.07),"band",[5000,11000])*np.sin(np.pi*T(.07)/.07)**2
def bell(fr,d=.16):
    t=T(d);return flt(np.sign(np.sin(2*np.pi*fr*t))+np.sign(np.sin(2*np.pi*fr*1.504*t)),"band",[600,6000])*np.exp(-22*t)*.35
def conga(fr,d=.25,k=16):
    t=T(d);return np.sin(2*np.pi*(fr*t+ .25*fr/30*(1-np.exp(-30*t))))*np.exp(-k*t)+.12*noise(d)*np.exp(-180*t)
def harm(m,d,cut,res,dec,nmax=48,glide=None):
    t=T(d);fr=f(m)*np.ones_like(t)
    if glide is not None: fr=f(m)+(f(glide)-f(m))*np.exp(-t*45)
    ph=2*np.pi*np.cumsum(fr)/SR;c=cut*(.25+np.exp(-dec*t));x=np.zeros_like(t)
    for h in range(1,nmax):
        hf=h*f(m)
        if hf>15000:break
        r=hf/c; g=1/np.sqrt((1-r*r)**2+(r/res)**2); x+=np.sin(h*ph)/h*np.minimum(g,res)
    e=np.minimum(1,t/.003)*np.minimum(1,(d-t)/.012); return x*e
def stab(ms,d=.3,k=9,org=False):
    t=T(d);x=np.zeros_like(t)
    for m in ms:
        fr=f(m)
        if org:
            for h,a in((1,1),(2,.8),(3,.55),(4,.35),(6,.2),(8,.15)): x+=a*np.sin(2*np.pi*fr*h*t)
        else:
            for h in range(1,12): x+=np.sin(2*np.pi*fr*h*(1+.0004*h*h)*t)/h**1.15*np.exp(-(k*.5+h*1.1)*t)
    e=np.minimum(1,t/.002)*np.minimum(1,(d-t)/.02); return np.tanh(.35*x*e*(np.exp(-k*t) if org else 1))
bars=int(np.ceil(TL["end"]/BAR)); roots=[45,45,50,52]
ch={45:[57,60,64,67],50:[57,60,62,65],52:[56,59,62,64]}
acid=[0,0,12,0,3,0,7,12,0,10,0,12,3,0,-2,7]; aon=[1,0,1,1,0,1,1,0,1,1,0,1,1,0,1,1]
mont=[1,0,0,1,0,1,1,0,1,0,1,1,0,1,0,1]
# level tables by bar: k=kick b=bass a=acid h=hats c=clap p=piano o=organ q=perc
def lv(b):
    d=dict(k=1,b=1,a=0,h=1,c=1,p=0,o=0,q=1,cut=900)
    if b<2:d.update(k=1 if b==1 else 0,b=0,c=0,h=b,a=1,cut=350+300*b)
    elif b<5:d.update(o=1)
    elif b<8:d.update(p=0,a=1,cut=600,c=0)
    elif b<13:d.update(a=1,cut=700+150*(b-8),o=b>=11)
    elif b<15:d.update(k=0,b=0,c=0,a=1,cut=800+900*(b-13),q=0)
    elif b<21:d.update(p=1,a=1,cut=1500)
    elif b<27:d.update(k=0,b=0,c=0,h=0,o=1,q=1)
    elif b<31:d.update(o=1,p=b>=29)
    elif b<39:d.update(a=1,cut=700+130*(b-31),p=0,o=b>=37)
    elif b<44:d.update(a=1,cut=600+500*(b-39),k=0 if b==43 else 1,b=b!=43,o=b<41)
    elif b<50:d.update(p=1,o=1)
    elif b<54:d.update(p=1,a=1,cut=1800,o=1)
    else:d.update(k=0,b=0,c=0,h=0,q=0)
    return d
for b in range(bars):
    L=lv(b);t0=b*BAR;r=roots[b%4]
    for s in range(16):
        t=t0+s*S16+(S16*.12 if s%2 else 0)
        if L["k"] and s%4==0:add("kick",t0+s*S16,KICK,.95)
        if L["b"] and s%4 in(2,3) : add("bass",t,harm(r-12 if s%8<6 else r-5,S16*.95,260,1.6,9,14),.5)
        if L["a"] and aon[s]: add("acid",t,harm(r+acid[s],S16*(1.6 if s in(3,9) else .8),L["cut"]*(1.5 if s%8==3 else 1),6.5,14,glide=r+acid[s-1] if s in(3,6,12) else None),.10,.15)
        if L["h"]:
            if s%4==2:add("perc",t0+s*S16,OH,.22,.2)
            add("perc",t,CH,.12 if s%2 else .07,-.25)
        if L["q"]:
            add("perc",t,SH,(.12,.05,.09,.05)[s%4],.45)
            if s in(3,10,14,15):add("perc",t,conga(215 if s!=10 else 160),.22,-.4)
            if (b%2==0 and s in(4,8)) or (b%2 and s in(0,6,12)):add("perc",t,bell(560),.13,.35)
        if L["c"] and s in(4,12):add("perc",t0+s*S16,CLAP,.5)
        if L["p"] and mont[s]:
            c=ch[r];add("keys",t,stab([c[0]+12,c[2]+12,c[0]+24] if s%4 in(0,3) else [c[1]+12,c[3]+12],.32,5),.30,-.2)
        if L["o"] and s in((0,3,6,11,14) if 21<=b<27 else (3,6,11)):add("keys",t,stab(ch[r],.24,9,True),.24 if b<21 or b>=27 else .2,.2)
def riser(a,z,g=.22):
    d=z-a;t=T(d);x=noise(d);out=np.zeros_like(x);n=24
    for i in range(n):
        s=slice(i*len(x)//n,(i+1)*len(x)//n);fc=400*(20**(i/n));out[s]=flt(x,"band",[fc,min(fc*2,20000)])[s]
    add("fx",a,out*(t/d)**2,g)
riser(24.96,28.8,.35);riser(80.6,84.48,.35);riser(93.6,96,.25);riser(50,51.84,.2)
for i in range(16): add("perc",26.88+i*B/4*1,CLAP,.08+.02*i)
def crash(t,g=.25): add("fx",t,flt(noise(1.8),"high",4500)*np.exp(-2.6*T(1.8)),g)
for t in(1.92,9.6,28.8,51.84,59.52,84.48,96.0):crash(t)
def whoosh(t,d=.5,g=.3): x=flt(noise(d),"band",[500,3500]);add("fx",t-d*.6,x*np.sin(np.pi*T(d)/d)**2,g)
for s in list(TL["scenes"].values())[1:]:whoosh(s)
def pop(t,m=84,g=.2,pan=0): x=T(.12);add("fx",t,np.sin(2*np.pi*(f(m)*x+f(m)*.5*x*np.exp(-30*x)))*np.exp(-32*x),g,pan)
def ding(t,m=88,g=.16):
    x=T(.9);add("fx",t,sum(a*np.sin(2*np.pi*f(m)*h*x)*np.exp(-k*x) for h,a,k in((1,1,5),(2.76,.4,9),(5.4,.2,14))),g)
V=TL["vo"]
# token pour patter: more grains, denser
for a,z,n,p in((16.4,19.55,900,-.35),(20.95,22.35,170,.35)):
    for u in np.sort(R.random(n)): 
        d=T(.018);add("fx",a+u*(z-a),np.sin(2*np.pi*R.uniform(1400,4200)*d)*np.exp(-260*d),.05,p+R.uniform(-.2,.2))
for i in range(6): pop(11.05+i*.12,76+i*2,.14)
pop(13.9,79);ding(14.95,91,.08)
ding(28.8+.70,88);ding(28.8+2.25,81,.1);ding(33.4,88);ding(36.5,81,.1)
for i,t in enumerate((25.0+1.68,25.0+2.71)):pop(t,79+i*3)
x=T(.05);add("fx",45.56,flt(noise(.05),"band",[1200,6000])*np.exp(-130*x),.9);add("fx",45.62,flt(noise(.05),"band",[700,3000])*np.exp(-130*x),.6)
pop(44.0,80);pop(63.5,74);pop(64.6,86,.28);pop(57.9,72,.3);ding(56.75,88);ding(73.0,91);pop(86.9,84);pop(89.7,77);ding(92.9,88)
for t in(98.35,99.1,100.25):pop(t,81,.25)
def tape(t,d=.5,up=False):
    x=T(d);fr=90+520*(np.exp(-7*x) if not up else (x/d)**2);add("fx",t,np.sin(2*np.pi*np.cumsum(fr)/SR)*np.sin(np.pi*x/d)**.5,.16)
tape(69.45);tape(69.98,.35,True);tape(70.42);tape(70.95,.35,True)
# glue
time=np.arange(N)/SR; beat=(time%B); sc=np.ones(N)
kb=np.array([lv(min(int(x/BAR),bars-1))["k"] for x in time[::441]]).repeat(441)[:N] if False else None
bi=np.minimum((time/BAR).astype(int),bars-1);kon=np.array([lv(b)["k"] for b in range(bars)])[bi]
sc=1-kon*.75*np.exp(-beat*9)
def rev(x,d=1.4,g=.2):
    n=noise(d)*np.exp(-4.5*T(d));m=flt(np.stack([n,np.roll(n,700)],1),"high",400);y=np.stack([fftconvolve(x[:,c],m[:,c])[:N] for c in(0,1)],1);return x+g*y/np.sqrt((m**2).sum()/2)
mus=bus["kick"]*.8+bus["bass"]*sc[:,None]*.75+rev(bus["acid"],.8,.25)*sc[:,None]*.9+rev(bus["keys"],1.2,.3)*sc[:,None]*.9+rev(bus["perc"],.5,.12)*.8
# arrangement automation: night breakdown darker, mute for switch, two restarts cut the music
def auto(a,z,v,fd=.02): 
    e=np.clip(np.minimum((time-a)/fd,(z-time)/fd),0,1);return 1-(1-v)*e
low=flt(mus,"low",900,2); w=np.clip(np.minimum((time-40.32)/.4,(51.84-time)/.6),0,1)[:,None]*.75; w=np.maximum(w,np.clip((1.6-time)/1.2,0,1)[:,None]); mus=mus*(1-w)+low*w*1.25
g=auto(45.5,46.9,.0,.03)*auto(69.45,70.05,.0,.05)*auto(70.42,71.04,.0,.05)*auto(28.32,28.8,.15,.01)
mus*=g[:,None]; 
mus/=np.abs(mus).max()
if __import__("os").environ.get("MUSIC"):  # swap in a real track, starting MUSIC_START seconds in, at the score's loudness
    e=__import__("os").environ;raw=subprocess.run(["ffmpeg","-v","error","-ss",e.get("MUSIC_START","0"),"-i",e["MUSIC"],"-f","f32le","-ac","2","-ar",str(SR),"-"],capture_output=True,check=True).stdout
    level=np.sqrt((mus**2).mean());x=np.frombuffer(raw,np.float32).reshape(-1,2)[:N];mus=np.zeros((N,2));mus[:len(x)]=x;mus*=g[:,None];mus*=level/np.sqrt((mus**2).mean())
vo=np.zeros(N)
for k,t in V.items():
    raw=subprocess.run(["ffmpeg","-v","error","-i",f"vo/{k}.mp3","-f","f32le","-ac","1","-ar",str(SR),"-"],capture_output=True).stdout
    x=np.frombuffer(raw,np.float32).copy();i=int(t*SR);vo[i:i+len(x)]+=x
vo=flt(vo,"high",90);vo/=np.sqrt((vo[np.abs(vo)>.01]**2).mean());vo=np.tanh(vo*.21*1.1)
env=np.sqrt(flt(vo**2,"low",3,1).clip(0));duck=1-.62*np.clip(env/.06,0,1)
# carve speech band out of music while speaking
mid=flt(mus,"band",[700,3800],1);d=(1-duck)/.62
m=mus-mid*(d*.45)[:,None]
vr=rev(np.stack([vo,vo],1),.5,.06)
mix=vr*1.0+m*.62*duck[:,None]+rev(bus["fx"],1.,.2)*.75*(.55+.45*duck)[:,None]
fade=np.clip((TL["end"]-time)/1.6,0,1)[:,None];mix*=fade
import os
wavfile.write("build/mix_raw.wav",SR,(mix/np.abs(mix).max()*.95*32767).astype(np.int16))
def rms(x):return 20*np.log10(np.sqrt((x**2).mean())+1e-9)
s=env>.03;print("voice/music dB under speech",round(rms(vr[s])-rms((m*.62*duck[:,None])[s]),1),"music alone",round(rms((m*.62)[~s]),1))
