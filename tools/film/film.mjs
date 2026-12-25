import {createRequire} from "module";import fs from "fs";import {spawn} from "child_process"
const {createCanvas,loadImage,GlobalFonts}=createRequire(import.meta.url)("@napi-rs/canvas")
for(const w of [500,700,900])GlobalFonts.registerFromPath(`build/Out${w}.ttf`,"Out"+w)
const TL=JSON.parse(fs.readFileSync("timeline.json")),V=TL.vo,S=TL.scenes,B=60/TL.bpm,W=1920,H=1080,FPS=60
const words=Object.fromEntries(Object.keys(V).map(k=>[k,JSON.parse(fs.readFileSync(`vo/${k}.json`))]))
const w=(l,i)=>V[l]+words[l][i][1]
const img={};for(const k of["m0","m1","m2","sunday"])img[k]=await loadImage("build/"+k+".png")
// ---- maths
const cl=(x,a=0,b=1)=>x<a?a:x>b?b:x,P=(t,a,d)=>cl((t-a)/d),mix=(a,b,u)=>a+(b-a)*u
const io=u=>u<.5?4*u*u*u:1-(-2*u+2)**3/2,out=u=>1-(1-u)**3,back=u=>u<=0?0:u>=1?1:1+2.4*(u-1)**3+1.4*(u-1)**2,ssm=u=>u*u*(3-2*u)
let seed=9;const rnd=()=>{seed=(seed+0x6d2b79f5)|0;let t=Math.imul(seed^(seed>>>15),1|seed);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296}
const beat=t=>{const u=(t%B)/B;return Math.exp(-5*u)},bob=t=>Math.abs(Math.sin(Math.PI*t/B))
const hex=c=>[1,3,5].map(i=>parseInt(c.slice(i,i+2),16)),cmix=(a,b,u)=>{a=hex(a);b=hex(b);return"#"+a.map((x,i)=>Math.round(mix(x,b[i],u)).toString(16).padStart(2,"0")).join("")}
const INK="#1d1135",CREAM="#fff8ee",CORAL="#ff4a34",GOLD="#ffb31a",LILAC="#8f7be8"
// ---- the 13,400 dots: 0..1965 = Attaché's measured prompt, the rest = Hermes's
const NA=1966,NH=11434,N=NA+NH,r1=new Float32Array(N),r2=new Float32Array(N),r3=new Float32Array(N),gs=new Uint8Array(N)
for(let i=0;i<N;i++){r1[i]=rnd();r2[i]=rnd();r3[i]=rnd();gs[i]=(i<NA?0:2)+(rnd()<.3?1:0)}
const rank=new Uint32Array(N);{const a=[...Array(N).keys()];for(let i=N-1;i>0;i--){const j=rnd()*(i+1)|0;[a[i],a[j]]=[a[j],a[i]]}a.forEach((v,i)=>rank[v]=i)}
function wordPts(str,size,cx,cy,maxW=1700){const c=createCanvas(W,H),x=c.getContext("2d");x.font=`${size}px Out900`;let m=x.measureText(str).width;if(m>maxW){size*=maxW/m;x.font=`${size}px Out900`}x.textAlign="center";x.textBaseline="alphabetic";x.fillText(str,cx,cy);const d=x.getImageData(0,0,W,H).data
 const get=p=>{const o=[];let r=0;for(let y=0;y<H;y+=p*.866,r++)for(let X=(r%2)*p/2;X<W;X+=p)if(d[((y|0)*W+(X|0))*4+3]>140)o.push([X,y]);return o}
 let lo=2,hi=14;for(let k=0;k<18;k++){const p=(lo+hi)/2;get(p).length>N?lo=p:hi=p}
 const o=get(hi),p=hi;while(o.length<N){const q=o[rnd()*o.length|0];o.push([q[0]+rnd()*2,q[1]+rnd()*2])}
 o.sort((a,b)=>a[0]-b[0]);const X=new Float32Array(N),Y=new Float32Array(N);o.slice(0,N).forEach((q,i)=>{X[i]=q[0];Y[i]=q[1]});return{X,Y,p}}
const SAT=wordPts("SATURDAY",390,960,690),SUN=wordPts("SUNDAY",430,960,700),DOIT=wordPts("DO IT.",520,1240,690,1120),NAME=wordPts("Attaché",430,960,430,1500)
// scratch output for a dot
const O={x:0,y:0,r:0}
const set=(x,y,r)=>{O.x=x;O.y=y;O.r=r}
const eq=(i,t,base,amp)=>{const c=Math.floor(r1[i]*96),h=(.25+.75*Math.abs(Math.sin(c*.37+t*1.3)*Math.cos(c*.13-t*.9)))*(.45+.55*beat(t+((c%4)*B)/4));set(10+c*20+(r3[i]*3|0)*5,base-Math.pow(r2[i],1)*amp*h,2.3)}
const halo=(i,t,cx,cy,R0,R1,sq,sp)=>{const q=Math.sqrt(r1[i]),R=mix(R0,R1,q),a=r2[i]*6.283+t*sp*(1.6-q)+Math.sin(R*.012)*2.2;set(cx+Math.cos(a)*R,cy+Math.sin(a)*R*sq,1.6+r3[i]*2)}
// bins
const PIT=6.5,COLS=117,BY=905,heap=(j,x0)=>[x0+(j%COLS)*PIT+((j/COLS|0)%2)*3,BY-(j/COLS|0)*PIT]
const slotH=i=>i-NA
const POURH=[w("tok2",0)+.15,3.25],POURA=[w("tok3",0)+.05,1.35]
const RT=[.70,2.25],lane=[500,815],GO=w("race1",7),REP=w("race2",0)+.6,X0=300,X1=1500
const raceClock=t=>t<GO?0:t<REP-.6?t-GO:t<REP?(1-io(P(t,REP-.6,.55)))*(REP-.6-GO):(t-REP)/2
const runX=(k,t)=>{const c=raceClock(t),u=cl(c/RT[k]);return mix(X0,X1,u)+(u>=1?out(cl((c-RT[k])*1.5))*70:0)}
const T3=w("race3",0)
const OFF=[w("int3",2)-.0,w("int3",4)+.33]
const LG=[w("lean2",0)+.15,w("lean2",5)+.15],TW=20,TP=12,HA=761,HH=6431,GY=905
const cam=t=>{const g=io(P(t,LG[0],LG[1]-LG[0])),top=Math.max(0,g*HH/TW*TP-640),z=io(P(t,w("lean2",7)-.1,1.0));const s=mix(1,.222,z),cy=mix(top,0,z);return{g,z,s,X:x=>960+(x-960)*mix(1,.62,z),px:(cx,dx)=>960+(cx-960)*mix(1,.62,z)+dx*s,Y:h=>GY-(h-cy)*s}}
const CHEER=w("pers1",6),SORRY=w("pers1",13)
const dots={
 hook(i,t){const s=io(P(t,V.hook2+.1,1)),k=i<NA?0:1
  const big=1+3.2*(1-out(P(t,-.4,1.7)));halo(i,t,mix(960,1410,out(P(t,0,1.1))),560,240*big,500*big,.72,.55);if(s>0){const x=O.x,y=O.y,r=O.r;k?halo(i,t,1350,570,250,490,.7,.5):halo(i,t,520,600,190,330,.62,.9);set(mix(x,O.x,s),mix(y,O.y,s),mix(r,O.r,s))}},
 tok(i,t){const k=i<NA?0:1,[a,d]=k?POURH:POURA,j=k?slotH(i):i,n=k?NH:NA,[hx,hy]=heap(j,k?130:1030),land=a+d*(j/n),fall=.55
  const wx=r1[i]*W+Math.sin(t*.8+r2[i]*6)*30,wy=30+r2[i]*95+Math.sin(t*1.7+r1[i]*20)*14
  if(t<land-fall)set(wx,wy,2.4);else{const u=P(t,land-fall,fall);let y=mix(wy,hy,u*u);if(u>=1){const q=t-land;y-=Math.abs(Math.sin(q*16))*14*Math.exp(-q*9)}set(mix(wx,hx,ssm(Math.min(1,u*1.3))),y,2.75)}},
 race(i,t){const k=i<NA?0:1,lag=r1[i]**1.5,s=io(P(t,T3-.4+r2[i]*.3,.7));let x=runX(k,Math.max(t-lag*(k?.62:.34)*(t>REP?1.7:1),t<REP-.6?0:Math.min(t,REP)));const f=k?1:.72
  const y=lane[k]-22-r2[i]*r2[i]*(k?165:90)*(.5+lag*.6)+Math.sin(t*9+r3[i]*40)*4;x+=-75*f-lag*(k?230:150)-r3[i]*50;set(x,y,2.6)
  if(s>0){const a=O.x,b=O.y;eq(i,t,1085,190);set(mix(a,O.x,s),mix(b,O.y,s),2.5)}},
 light(i,t){const m=r3[i]<.55;let x=r1[i]*W,y=m?200+(x-960)*-.28+(r2[i]+r2[(i*7)%N]-1)*300:r2[i]*H;x=(x+t*5)%W;set(x,y,(.55+1.5*r3[(i*3)%N]**5)*(.75+.25*Math.sin(t*3+r1[i]*90)))},
 rule(i,t){const a=w("rule1",12)-.45,s=io(P(t,a+r1[i]*.18,.45));halo(i,t,350,600,230,400,.8,.9);if(s>0){const j=rank[i],x=O.x,y=O.y,r=O.r;const k=1+.035*beat(t);set(mix(x,1240+(DOIT.X[j]-1240)*k,s),mix(y,520+(DOIT.Y[j]-520)*k,s),mix(r,DOIT.p*.57,s))}},
 int(i,t){const j=rank[i],q=j/N,a=60.0+q*4.6;let u=out(P(t,a,.7));const sx=1920+r1[i]*300,sy=250+r2[i]*700
  let x=mix(sx,SAT.X[j],u),y=mix(sy,SAT.Y[j]+Math.sin(t*2.2+SAT.X[j]*.006)*7,u)-Math.sin(u*3.14)*120*(r3[i]-.3),r=SAT.p*.57
  const c=w("int2",8)+(r2[i])*.35,v=io(P(t,c,.85));if(v>0){const sw=Math.sin(v*3.1416),an=r3[i]*6.28+v*3;x=mix(x,SUN.X[j],v)+Math.cos(an)*sw*330;y=mix(y,SUN.Y[j]+Math.sin(t*2.2+SUN.X[j]*.006)*7,v)+Math.sin(an)*sw*230;r=mix(r,SUN.p*.57,v)}
  for(const o of OFF){const d=t-o-r1[i]*.08;if(d>0){const f=Math.min(1040-r2[i]*46,y+1900*d*d),b=io(P(t,o+.5+r1[i]*.12,.36));y=mix(f,y,b);x+=(r3[i]-.5)*120*Math.min(1,d*3)*(1-b)}}
  const p=io(P(t,w("int3",8)+r1[i]*.35,.7));if(p>0){const x2=x,y2=y;halo(i,t,960,600,430,800,.45,.7);set(mix(x2,O.x,p),mix(y2,O.y,p),mix(r,2.6,p));return}set(x,y,r)},
 lean(i,t){const k=i<NA?0:1,j=k?i-NA:i,n=k?HH:HA,c=cam(t);if(j>=n){eq(i,t,1300,100);set(O.x,1130,0);return}const row=j/TW|0,col=j%TW-(TW-1)/2,cx=k?1240:640;let h=(row+.5)*TP
  let g=k?P(t,LG[0]-.05+(LG[1]-LG[0])*0,.01):1;if(k){const top=c.g*HH/TW*TP;const over=h-top;if(over>0)h=top+over*.0+600+r1[i]*500,g=0}
  set(c.px(cx,col*TP),c.Y(h),g?Math.max(1.35,5.1*c.s):0)},
 pers(i,t){const s=io(P(t,V.pers2-.5+r2[i]*.25,.7));if(t<CHEER)eq(i,t,1085,170);else{const d=t-CHEER-r3[i]*.25,a=-Math.PI/2+(r1[i]-.5)*2.5,sp=500+r2[i]*1500;if(d<=0){eq(i,t,1085,170)}else{const dr=1-Math.exp(-2*d);let x=470+Math.cos(a)*sp*dr*.75+Math.sin(d*5+r3[i]*30)*18,y=640+Math.sin(a)*sp*dr*.6+190*d*d*(.5+r3[i]*.5);const fl=1078-r2[(i*5)%N]*26;set(cl(x,-20,1940),Math.min(y,fl),3.6)}}
  if(s>0){const x=O.x,y=O.y,ray=(i%28),a=ray/28*6.283+t*.16+(r2[i]-.5)*.09,R=((r1[i]+t*.14)%1);const rr=470+R*900;set(mix(x,960+Math.cos(a)*rr,s),mix(y,520+Math.sin(a)*rr*.85,s),mix(O.r,2.2+R*2.6,s))}},
 end(i,t){const j=rank[i],u=t-96,k=1+.02*beat(t);set(960+(NAME.X[j]-960)*k,330+(NAME.Y[j]-330)*k+Math.sin(t*2.4+NAME.X[j]*.007)*6,NAME.p*.57)}
}
const look={ // bg, four dot colours
 hook:[GOLD,[CORAL,"#ff7a4d",INK,"#5a37a8"]],tok:["#ffd0dc",[CORAL,"#ff7357","#3a2275","#6a4bc4"]],race:["#0c6b6a",["#ffcf4a","#ff8a5c","#c9bcff","#9fe3d6"]],
 light:["#131a4a",["#fff3c4","#ffd98a","#cfd6ff","#fff8ee"]],rule:["#ff5a45",[CREAM,"#ffe08a",INK,"#2c1440"]],int:["#8ed4ff",[CORAL,"#ff7357",INK,"#2b1c58"]],
 lean:["#bdf0cb",[CORAL,"#ff7357","#3a2275","#5b3fb0"]],pers:["#ff9cc6",[CORAL,CREAM,"#7a4be0","#1f8f8a"]],end:[GOLD,["#e0301e",CORAL,INK,"#2c1a55"]]}
const names=Object.keys(S),starts=Object.values(S)
// ---- drawing helpers
let c;const VOID=createCanvas(8,8).getContext('2d')
const spr={};function sprite(col){if(spr[col])return spr[col];const s=createCanvas(32,32),x=s.getContext("2d");x.fillStyle=col;x.beginPath();x.arc(16,16,15,0,7);x.fill();return spr[col]=s}
function txt(s,x,y,size,col=INK,wt=900,al="left",a=1){if(a<=0)return;c.save();c.globalAlpha*=a;c.font=`${size}px Out${wt}`;c.fillStyle=col;c.textAlign=al;c.textBaseline="alphabetic";c.fillText(s,x,y);c.restore()}
function pop(t,t0,x,y,fn,d=.34){const u=P(t,t0,d);if(u<=0)return;const s=back(u);c.save();c.translate(x,y);c.scale(s,s);c.globalAlpha*=Math.min(1,u*3);fn();c.restore()}
function rr(x,y,w,h,r,col,st,lw=6){c.beginPath();c.roundRect(x,y,w,h,r);if(col){c.fillStyle=col;c.fill()}if(st){c.strokeStyle=st;c.lineWidth=lw;c.stroke()}}
function width(s,size,wt=900){c.font=`${size}px Out${wt}`;return c.measureText(s).width}
// speech bubble; anchor = bubble's tail corner. side: which side the tail sits
function bubble(t,t0,x,y,lines,{size=44,bg=CREAM,fg=INK,side="l",wt=700,type=0}={}){pop(t,t0,x,y,()=>{const ww=Math.max(...lines.map(l=>width(l,size,wt)))+70,h=lines.length*size*1.22+46,ox=side=="l"?0:-ww;c.fillStyle=bg;c.beginPath();const q=side=="l"?1:-1;c.moveTo(q*30,-12);c.lineTo(q*-14,26);c.lineTo(q*85,-12);c.fill();rr(ox,-h,ww,h,34,bg);let n=type?Math.floor((t-t0)*type):1e9;lines.forEach((l,k)=>{txt(l.slice(0,Math.max(0,n)),ox+35,-h+size*1.02+22+k*size*1.22-4,size,fg,wt);n-=l.length})})}
function face(x1,x2,y,o,t){const bl=(t*.9+(o.id||0)*.37)%3.1<.11||o.shut;c.fillStyle=c.strokeStyle=INK;c.lineWidth=6;c.lineCap="round";const lx=(o.lx||0)*6,ly=(o.ly||0)*5
 for(const x of[x1,x2]){if(o.happy){c.beginPath();c.moveTo(x-13,y+5);c.quadraticCurveTo(x,y-15,x+13,y+5);c.stroke()}else if(bl){c.beginPath();c.moveTo(x-13,y+2);c.quadraticCurveTo(x,y+10,x+13,y+2);c.stroke()}else{c.fillStyle=INK;c.beginPath();c.ellipse(x+lx,y+ly,12,15,0,0,7);c.fill();c.fillStyle="#fff";c.beginPath();c.arc(x+4+lx*1.3,y-5+ly*1.3,4.6,0,7);c.fill()}}
 if(o.blush){c.globalAlpha*=o.blush;c.fillStyle="#ff6f7d";for(const x of[x1-24,x2+24]){c.beginPath();c.ellipse(x,y+28,14,9,0,0,7);c.fill()}c.globalAlpha/=o.blush}
 const m=(x1+x2)/2,my=y+42;c.strokeStyle=INK;c.lineWidth=6;c.beginPath();if(o.mouth=="open"){c.fillStyle="#5a1f2a";c.moveTo(m-26,my-6);c.quadraticCurveTo(m,my-2,m+26,my-6);c.quadraticCurveTo(m+20,my+28,m,my+28);c.quadraticCurveTo(m-20,my+28,m-26,my-6);c.fill();c.fillStyle="#ff7a86";c.beginPath();c.ellipse(m,my+19,11,7,0,0,7);c.fill()}else if(o.mouth=="sad"){c.moveTo(m-20,my+12);c.quadraticCurveTo(m,my-6,m+20,my+12);c.stroke()}else if(o.mouth=="o"){c.fillStyle="#5a1f2a";c.ellipse(m,my+4,9,12,0,0,7);c.fill()}else{c.moveTo(m-24,my-3);c.quadraticCurveTo(m,my+17,m+24,my-3);c.stroke()}}
function limbs(xl,xr,ay,lx1,lx2,ly,o,len=62){c.strokeStyle="#2c2140";c.lineWidth=12;c.lineCap="round";c.lineJoin="round";const L=o.al??.55,Rr=o.ar??.55
 c.beginPath();c.moveTo(xl,ay);c.lineTo(xl-Math.sin(L)*len,ay+Math.cos(L)*len);c.moveTo(xr,ay);c.lineTo(xr+Math.sin(Rr)*len,ay+Math.cos(Rr)*len);c.stroke()
 const run=o.run;for(const[k,x]of[[0,lx1],[1,lx2]]){const a=run!=null?Math.sin(run+k*Math.PI)*.95:0,up=run!=null?Math.max(0,Math.cos(run+k*Math.PI))*20:0;c.beginPath();c.moveTo(x,ly);const kx=x+Math.sin(a)*30,ky=ly+30-up*.3;c.lineTo(kx,ky);c.lineTo(kx+Math.sin(a-.45*(run!=null))*28,440-up);c.lineTo(kx+Math.sin(a-.45*(run!=null))*28+13,440-up);c.stroke()}}
function body(x,y,s,o,t,fn){c.save();if(!o.noshadow){c.fillStyle="rgba(20,10,40,.17)";c.beginPath();c.ellipse(x,y+4,96*s*(o.wide||1),13*s,0,0,7);c.fill()}c.translate(x,y-(o.hop||0));c.rotate(o.rot||0);const q=o.sq||0;c.scale(s*(1+q),s*(1-q));c.translate(-160,-440);fn();c.restore()}
// Attaché's own presenter, redrawn from tools/placeholder-art.ts with a movable rig
function suitcase(x,y,s,t,o={}){body(x,y,s,o,t,()=>{limbs(66,254,285,122,198,380,o);c.strokeStyle="#5b3423";c.lineWidth=15;c.beginPath();c.moveTo(126,176);c.lineTo(126,150);c.quadraticCurveTo(126,132,144,132);c.lineTo(176,132);c.quadraticCurveTo(194,132,194,150);c.lineTo(194,176);c.stroke()
 rr(60,172,200,214,30,"#a9673f","#5b3423",8);c.fillStyle="rgba(255,255,255,.13)";c.beginPath();c.roundRect(72,184,176,16,8);c.fill();c.fillStyle=o.band||CORAL;c.fillRect(64,330,192,22);rr(146,324,28,34,6,"#ffe3a1","#5b3423",4);face(124,196,244,o,t)})}
function trunk(x,y,s,t,o={}){o={wide:1.75,id:3,...o};body(x,y,s,o,t,()=>{limbs(2,318,280,90,230,380,o,58);c.strokeStyle="#3a2a78";c.lineWidth=15;c.beginPath();c.moveTo(118,92);c.quadraticCurveTo(118,58,160,58);c.quadraticCurveTo(202,58,202,92);c.stroke()
 rr(-4,86,328,300,26,LILAC,"#3a2a78",8);c.fillStyle="#6a56c4";c.fillRect(34,90,26,292);c.fillRect(260,90,26,292);c.strokeStyle="#3a2a78";c.lineWidth=6;c.beginPath();c.moveTo(0,150);c.lineTo(320,150);c.stroke();rr(143,136,34,32,6,"#ffe3a1","#3a2a78",4);face(118,202,232,o,t)})}
let BG=GOLD;function foot(s,col=INK,a=.72,y=1046){if(a<=0)return;c.save();c.globalAlpha*=Math.min(1,a*1.2);const ww=width(s,27,500);rr(960-ww/2-24,y-34,ww+48,50,25,BG);c.restore();txt(s,960,y,27,col,500,"center",Math.min(1,a*1.15))}
const num=n=>Math.round(n).toLocaleString("en-US")
const scenes={
 hook(t){const u=P(t,.45,.5),land=.95,s2=io(P(t,V.hook2+.1,.9)),fall=(1-u*u)*900,hop=u<1?fall:bob(t)*16,sq=t>land&&t<land+.3?.16*Math.sin((t-land)/.3*Math.PI):.03*beat(t)
  const h=t>w("hook1",6)&&t<V.hook2
  scenes.o=()=>{suitcase(mix(1410,520,s2),mix(880,850,s2),mix(1.75,1.12,s2),t,{hop,sq,noshadow:t<.8,al:h?1.9+Math.sin(t*13)*.2:.6,ar:t>w("hook1",0)-.1&&t<w("hook1",2)?2.5+Math.sin(t*16)*.35:h?1.9-Math.sin(t*13)*.2:.6,mouth:t>V.hook2?"smile":"open",lx:s2>0?1:-.6})
  const v=out(P(t,w("hook2",7)-.35,.6));if(v>0){trunk(mix(2300,1350,v),850,1.5,t,{hop:bob(t+.1)*8,lx:-1,ar:.5,al:t>w("hook2",8)?2.3+Math.sin(t*12)*.25:.5})}
  c.save();c.globalAlpha=1-P(t,V.hook2-.1,.3);const X=120
  pop(t,w("hook1",0),X,300,()=>txt("Meet",0,0,96));pop(t,w("hook1",1),X,470,()=>txt("Attaché",-6,0,200,CORAL===GOLD?INK:"#d92c1c"));pop(t,w("hook1",3)-.1,X,610,()=>txt("an AI helper",0,0,92));pop(t,w("hook1",8),X,725,()=>txt("that packs light",0,0,92));c.restore()
  pop(t,V.hook2+.55,520,1000,()=>txt("Attaché",0,0,84,INK,900,"center"));pop(t,w("hook2",8),1350,1000,()=>txt("Hermes Agent",0,0,84,INK,900,"center"));pop(t,w("hook2",1),960,190,()=>txt("Let’s test them both",0,0,104,INK,900,"center"))}},
 tok(t){const A=t<V.tok2-.15?1:1-P(t,V.tok2-.15,.3);scenes.o=()=>{}
  if(A>0){c.save();c.globalAlpha*=A;const parts=["What"," time"," is"," dinner","?"],size=150,sp=io(P(t,w("tok1",3)-.1,.6)),ws=parts.map(p=>width(p.trim(),size)),gap=mix(38,74,sp);gap;const gaps=[1,1,1,0].map((g,i)=>mix(g?40:4,78,sp)),tot=ws.reduce((a,b)=>a+b)+gaps.reduce((a,b)=>a+b);let x=960-tot/2;const cols=["#ff8f7e","#ffc93d","#7fd8c4","#b7a6ff","#ffffff"]
   const y0=mix(560,470,io(P(t,w("tok1",7)-.2,.5)));parts.forEach((p,i)=>{const hop=Math.sin(P(t,11.05+i*.12,.35)*Math.PI)*46,k=P(t,10.95+i*.12,.2);if(k>0){c.save();c.globalAlpha*=k;rr(x-30,y0-132-hop,ws[i]+60,184,30,cols[i]);c.restore()}txt(p.trim(),x,y0-hop,size);x+=ws[i]+(gaps[i]||0)})
   pop(t,w("tok1",6),960,y0+150,()=>txt("5 tokens",0,0,84,"#d92c1c",900,"center"))
   pop(t,w("tok1",11)-.35,420,830,()=>{const R=78;c.fillStyle=CREAM;c.strokeStyle=INK;c.lineWidth=11;c.beginPath();c.arc(0,0,R,0,7);c.fill();c.stroke();const a=t*7;c.lineCap="round";c.beginPath();c.moveTo(0,0);c.lineTo(Math.sin(a)*52,-Math.cos(a)*52);c.moveTo(0,0);c.lineTo(Math.sin(a/8)*34,-Math.cos(a/8)*34);c.stroke();txt("more time",115,28,78)})
   pop(t,w("tok1",14)-.35,1130,830,()=>{const k=Math.cos((t-14.7)*5);c.save();c.scale(Math.max(.12,Math.abs(k)),1);c.fillStyle="#ffc93d";c.strokeStyle=INK;c.lineWidth=11;c.beginPath();c.arc(0,0,78,0,7);c.fill();c.stroke();txt("$",0,36,104,INK,900,"center");c.restore();txt("more money",115,28,78)});c.restore()}
  const u=P(t,V.tok2-.05,.4);if(u>0){c.save();c.globalAlpha*=u;c.fillStyle=INK;for(const x of[118,1018]){c.fillRect(x,911,784,7);}
   const nh=NH*P(t,POURH[0],POURH[1]),na=NA*P(t,POURA[0],POURA[1]);
   txt("Hermes Agent",130,980,58);txt("Attaché",1030,980,58);
   txt("1 dot = 1 token",1030,232,64,INK,900,"left",P(t,w("tok2",0)+.4,.3));txt("sent to the AI for one short question",1030,290,40,INK,700,"left",P(t,w("tok2",0)+.4,.3))
   pop(t,w("tok3",4)+.55,1030,480,()=>{txt("Almost 6 times fewer",0,0,82,"#d92c1c")});c.restore();foot("Hermes Agent 0.19.0, default setup, 27 tools. Attaché sandbox, 11 tools.",INK,.75*u,1046)
   scenes.o=()=>{c.globalAlpha=u;txt(num(nh),130,232,132,"#3a2275");if(t>POURA[0]-.1)txt(num(na),1030,752,132,"#d92c1c",900,"left",P(t,POURA[0]-.1,.2));c.globalAlpha=1;const v=out(P(t,POURA[0]+POURA[1]-.1,.4));if(v>0)suitcase(1660,mix(400,797,v*v),.72,t,{hop:v>=1?bob(t)*14:0,mouth:"open",happy:t>22.9,al:2.3,ar:2.3+Math.sin(t*14)*.2,noshadow:1})}}},
 race(t){for(const[k,y]of lane.entries()){c.fillStyle=k?"#0a5655":"#0f7f7c";c.fillRect(0,y-120+30,W,150);c.fillStyle="rgba(255,255,255,.35)";for(let x=-((0)%120);x<W;x+=120)c.fillRect(x,y+56,64,6)}
  const bars=io(P(t,T3-.4,.6));if(bars<1){c.save();c.globalAlpha*=1-bars;for(let i=0;i<20;i++)for(let j=0;j<3;j++){c.fillStyle=(i+j)%2?CREAM:INK;c.fillRect(X1+70+j*22,390+i*24.5,22,24.5)}c.restore()}
  scenes.o=()=>{const cT=raceClock(t);c.save();c.globalAlpha*=1-bars;
   if(t<GO){pop(t,w("race1",3),620,220,()=>{rr(-280,-85,560,130,65,GOLD);txt("Same computer",0,8,66,INK,900,"center")});pop(t,w("race1",5),1300,220,()=>{rr(-280,-85,560,130,65,GOLD);txt("Same question",0,8,66,INK,900,"center")})}
   else{txt(Math.min(cT,2.25).toFixed(2),1090,255,230,CREAM,900,"right");txt("seconds",1120,255,72,CREAM,700);if(t>REP-.6)pop(t,REP-.5,330,200,()=>{rr(-210,-70,420,110,55,GOLD);txt("Slow motion",0,5,60,INK,900,"center")});else pop(t,GO,330,200,()=>txt("Go!",0,30,150,GOLD,900,"center"))}
   for(const k of[0,1]){const f=cT>=RT[k],run=cT>0&&!f&&t>=GO,x=runX(k,t),bk=t>REP-.6&&t<REP,o={run:run||bk?t*(t>REP?17:30):undefined,rot:run?.1:bk?-.08:0,hop:run?Math.abs(Math.sin(t*(t>REP?17:30)))*8:f?bob(t)*(k?8:26):t<GO?2*beat(t):0,mouth:f?"open":run?"o":"smile",happy:f&&!k,al:f&&!k?2.6:run?1.3:.6,ar:f&&!k?2.6:run?1.3:.6,lx:1};(k?trunk:suitcase)(x,lane[k]+42,k?.62:.72,t,o)
    if(f)txt(RT[k].toFixed(2)+" s",1870,lane[k]-105,74,k?"#c9bcff":GOLD,900,"right");if(t<GO)txt(k?"Hermes Agent":"Attaché",470+(k?40:0),lane[k]+8,84,CREAM)}
   foot("Real start-up plus answer time, middle of 10 runs each. Both used the same stand-in AI, so only the helper is being timed.",CREAM,.85);c.restore()
   if(bars>0){c.save();c.globalAlpha*=bars;txt("How hard the computer worked",140,250,86,CREAM);for(const k of[0,1]){const L=[610,1390][k]*io(P(t,T3+.15+k*.1,1.1)),y=lane[k]-110;rr(140,y,Math.max(60,L),150,30,k?"#c9bcff":GOLD);txt(k?"Hermes Agent":"Attaché",180,y+100,74,INK);txt((([.97,2.21][k])*P(t,T3+.15+k*.1,1.1)).toFixed(2)+" s",140+L+28,y+104,84,CREAM)}
    c.globalAlpha*=1;suitcase(1690,lane[0]+42,.66,t,{hop:bob(t)*18,happy:1,mouth:"open",al:2.2,ar:2.2});txt("Processor time used, middle of 10 runs each.",140,308,30,CREAM,500,"left",.85);c.restore()}}},
 light(t){const off=t>=V.light2;c.fillStyle="#2c3a8f";c.beginPath();c.ellipse(500,1130,1100,220,0,0,7);c.fill()
  scenes.o=()=>{c.fillStyle="#2c3a8f";c.beginPath();c.ellipse(600,1120,1500,190,0,0,7);c.fill();c.fillStyle="#e8567a";c.fillRect(190,420,600,540);c.fillStyle="#b93763";c.beginPath();c.moveTo(130,430);c.lineTo(490,170);c.lineTo(850,430);c.fill();c.fillRect(660,190,70,150)
   for(const[k,x,y,l]of[[0,250,480,"Bedroom"],[1,530,480,"Bathroom"],[2,250,730,"Kitchen"],[3,530,730,"Living room"]]){const dark=k==0&&off,g=dark?0:1;if(g){const q=c.createRadialGradient(x+100,y+75,10,x+100,y+75,210);q.addColorStop(0,"rgba(255,214,110,.55)");q.addColorStop(1,"rgba(255,214,110,0)");c.fillStyle=q;c.fillRect(x-110,y-135,420,420)}rr(x,y,200,150,12,dark?"#231a4d":"#ffd766","#7d1f48",10);c.strokeStyle="#7d1f48";c.lineWidth=7;c.beginPath();c.moveTo(x+100,y);c.lineTo(x+100,y+150);c.stroke();txt(l,x+100,y+195,31,CREAM,700,"center")}
   if(off&&t<V.light2+.35){c.strokeStyle=GOLD;c.lineWidth=9*(1-P(t,V.light2,.35));c.beginPath();c.arc(350,555,130+P(t,V.light2,.35)*130,0,7);c.stroke()}
   suitcase(895,985,.62,t,{hop:off?bob(t)*9:0,lx:off?-1:1,ar:.6,al:t>V.light2-.25&&t<V.light2+.5?2:.6,mouth:off?"open":"smile"})
   pop(t,w("light1",0),980,170,()=>txt("Some jobs need no AI",0,0,76,CREAM))
   bubble(t,w("light1",8)-.15,1790,360,["Turn off the bedroom lights."],{side:"r",size:52,bg:GOLD,type:26});bubble(t,V.light2+.12,1000,520,["Bedroom lights off."],{size:52})
   pop(t,w("light2",3)-.08,980,750,()=>{txt("0",0,0,250,GOLD);txt("tokens",195,0,130,CREAM)})
   const d=P(t,w("light2",7)-.15,.35);if(d>0){c.save();c.globalAlpha*=d;const y=900;c.strokeStyle=GOLD;c.lineWidth=12;c.lineCap="round";c.beginPath();c.moveTo(1130,y);c.lineTo(1610,y);c.stroke();const q=((t*1.1)%1);c.fillStyle=CREAM;c.beginPath();c.arc(1130+480*q,y,17,0,7);c.fill();rr(985,y-52,150,104,52,GOLD);txt("You",1060,y+17,50,INK,900,"center");rr(1605,y-52,190,104,52,GOLD);txt("Light",1700,y+17,50,INK,900,"center")
    const j=P(t,w("light2",8)+.0,.75),jx=1370+j*210,jy=y-Math.sin(j*2.4)*90*(j>0?1:0)+j*j*130;c.translate(jx,jy);c.rotate(j*2.2);c.globalAlpha*=1-P(j,.75,.25);rr(-62,-50,124,100,24,"#ff6f8d");txt("AI",0,20,58,INK,900,"center");c.restore()}}},
 rule(t){scenes.o=()=>{const d=t>w("rule1",12)-.1;suitcase(350,900,1.45,t,{hop:bob(t)*(d?26:10),sq:.03*beat(t),mouth:d?"open":"smile",happy:d&&t<w("rule1",14),al:d?2.3:.6,ar:d?2.3:t>w("rule1",7)?1.6:.6,lx:1})
   pop(t,w("rule1",3)-.1,800,250,()=>txt("Attaché’s rule for itself",0,0,64,INK));pop(t,w("rule1",7)-.05,800,370,()=>txt("If you ask for it…",0,0,110,CREAM))
   const L=w("rule1",14),x=P(t,w("rule1",17)+.05,.5);if(t>L-.1){c.save();c.translate(x*x*900,-x*300);c.rotate(x*.5);bubble(t,L-.1,1000,920,["“Well, actually, before I do that…”"],{size:48,bg:INK,fg:CREAM});const k=P(t,w("rule1",17)-.22,.2);if(k>0){c.strokeStyle=GOLD;c.lineWidth=18;c.lineCap="round";c.beginPath();c.moveTo(995,900);c.lineTo(995+810*k,900-85*k);c.stroke()}c.restore()}
   foot("Its rulebook, soul.md, says: “A direct instruction gets done without relitigating it.”",INK,.85)}},
 int(t){const dk=Math.max(...OFF.map(o=>P(t,o,.1)*(1-P(t,o+.5,.25))));scenes.dim=dk;if(dk>0){c.fillStyle=`rgba(17,10,46,${dk*.86})`;c.fillRect(0,0,W,H)}
  scenes.o=()=>{const pg=P(t,w("int3",8)+.1,.6),A=1-P(t,w("int3",8)-.1,.3);c.save();c.globalAlpha*=A;bubble(t,59.9,130,200,["Make a page for Saturday"],{size:58,type:30});const s=w("int2",6);bubble(t,s,1790,300,["Sunday*"],{size:74,bg:CORAL,fg:CREAM,side:"r",wt:900})
   const done=t>w("int2",13),pr=done?1:t<w("int2",8)?.08+.55*P(t,60,5.6):mix(.05,1,io(P(t,w("int2",8),1.35)));if(t>60.2&&!dk){rr(560,880,800,34,17,"rgba(29,17,53,.18)");rr(560,880,Math.max(34,800*pr),34,17,done?CORAL:INK);txt(done?"Switched to Sunday":t<w("int2",8)?"Working on Saturday…":"Dropping Saturday…",960,980,56,INK,900,"center")}
   OFF.forEach((o,i)=>{if(t>o&&t<o+.62)txt("Restart "+(i+1),960,480,150,GOLD,900,"center",1-P(t,o+.45,.17))});c.restore()
   if(pg>0){const e=back(pg);c.save();c.translate(960,mix(1500,560,out(pg)));c.rotate(mix(.2,-.035,e));c.shadowColor="rgba(20,10,50,.35)";c.shadowBlur=50;c.shadowOffsetY=20;c.fillStyle="#fff";c.fillRect(-460,-312,920,624);c.shadowColor="transparent";c.drawImage(img.sunday,0,0,1350,915,-460,-312,920,624);c.restore()
    pop(t,w("int3",11),960,150,()=>txt("One page. The right day.",0,0,104,INK,900,"center"));suitcase(1600,990,.95,t,{hop:bob(t)*22,mouth:"open",happy:1,al:2.4,ar:1.2});foot("The real page from Attaché’s own demo. It survives two restarts and a lost message.",INK,.8)}}},
 lean(t){const k=cam(t);c.fillStyle="#7fcf98";c.fillRect(0,k.Y(0)+2,W,H);scenes.o=()=>{const s=k.s,hA=HA/TW*TP,hH=HH/TW*TP
   const g=P(t,LG[0]+.05,.2);if(g>0){c.save();c.globalAlpha*=g;for(let n=1;n<=8;n++){const h=n*hA;if(h>k.g*hH)break;const y=k.Y(h),x=k.px(1240,-120)-14;if(y<-20||y>H)continue;c.fillStyle=INK;const f=mix(1,.55,k.z);c.fillRect(x-70*f,y-3,70*f,6);txt(n+"×",x-84*f,y+22*f,66*f,INK,900,"right")}c.restore()}
   const yA=k.Y(hA);suitcase(k.px(640,-265),k.Y(0),.9*mix(1,.42,k.z),t,{hop:bob(t)*14*s,ly:g?-1:0,lx:1,mouth:g?"o":"open",al:g?.6:1.9,ar:g?.6:1.9})
   c.save();c.globalAlpha*=1-P(t,LG[0]+.1,.35);pop(t,w("lean1",4),800,560,()=>{txt("76 thousand",0,0,120,"#d92c1c");txt("lines of code",0,90,80,INK)});txt("1 dot = 100 lines",800,850,46,INK,700,"left",P(t,V.lean1+.3,.3));pop(t,V.lean1+.05,960,190,()=>txt("Built small",0,0,130,INK,900,"center"));c.restore()
   if(k.z<=0&&g>0&&t>LG[0]+.4){txt(num(Math.round(k.g*643)),1410,430,170,"#3a2275",900,"left",g);txt("thousand lines",1410,510,64,INK,900,"left",g)}
   const z=P(k.z,.75,.25);if(z>0){c.save();c.globalAlpha*=z;const xa=k.px(640,0),xh=k.px(1240,0);txt("Attaché",xa-150,840,76,"#d92c1c",900,"right");txt("76 thousand lines",xa-150,895,48,INK,700,"right");txt("Hermes Agent",xh+60,170,76,"#3a2275");txt("643 thousand lines",xh+60,228,48,INK,700);txt("More than",xh+60,460,56);txt("8 times",xh+60,590,140,INK);txt("as much code",xh+60,660,56);c.restore();foot("Each project’s own source code, counted by line. Outside packages not included.",INK,.85*z)}}},
 pers(t){scenes.o=()=>{const tv=io(P(t,V.pers2-.45,.7)),ch=t>CHEER-.1&&t<SORRY-.25,so=t>SORRY-.2;c.save();c.globalAlpha*=1-P(tv,.2,.5)
   suitcase(470,930-tv*0,1.55,t,{hop:ch?Math.abs(Math.sin(Math.PI*t/B))*70:so?0:bob(t)*16,rot:so?Math.sin(t*2.4)*.03:ch?Math.sin(t*13)*.06:0,happy:ch,mouth:ch?"open":so?"sad":"smile",blush:so?P(t,SORRY-.2,.4):0,ly:so?.8:0,al:ch?2.7:so?.25:.6,ar:ch?2.7:so?2.5:.6,lx:so?.6:.5})
   pop(t,w("pers1",1)-.05,900,240,()=>txt("Small, not boring",0,0,112,INK));bubble(t,CHEER,860,560,["called it. the cheaper","flight was the later one"],{size:62});bubble(t,SORRY,860,850,["i doubled a word in the","link, my bad. fixed one’s below"],{size:58,bg:INK,fg:CREAM});foot("Example messages from Attaché’s personality file.",INK,.8);c.restore()
   if(tv>0){const e=out(tv);c.save();c.translate(960,mix(1700,505,e));c.scale(1+.008*beat(t),1+.008*beat(t));const q=["m0","m1","m2"],T=[0,w("pers2",8)-.0,w("pers2",11)+.35];c.fillStyle=INK;c.beginPath();c.roundRect(-705,-412,1410,824,46);c.fill();c.beginPath();c.moveTo(-250,400);c.lineTo(-330,500);c.moveTo(250,400);c.lineTo(330,500);c.strokeStyle=INK;c.lineWidth=26;c.lineCap="round";c.stroke();c.beginPath();c.roundRect(-670,-377,1340,754,22);c.clip();let k=0;T.forEach((a,i)=>{if(t>=a)k=i});const u=k?io(P(t,T[k],.4)):1;if(k&&u<1)c.drawImage(img[q[k-1]],-670-1340*u,-377,1340,754);c.drawImage(img[q[k]],-670+1340*(1-u),-377,1340,754);c.restore();foot("Real screens from Attaché’s morning show, with made-up sample news.",INK,.85*tv)}}},
 end(t){scenes.o=()=>{const a=[["Packs light.",w("end1",2)],["Moves fast.",w("end1",4)],["Listens to you.",w("end1",7)]],L=t>w("end1",7)-.1;suitcase(1130,930,1.12,t,{hop:bob(t)*34,sq:.04*beat(t),mouth:"open",happy:(t%3.84)>1.92,al:2.0+Math.sin(t*6.5)*.5,ar:2.0-Math.sin(t*6.5)*.5})
   a.forEach((q,i)=>pop(t,q[1],170,660+i*122,()=>txt(q[0],0,0,104,INK)))
   pop(t,101.76,1560,790,()=>{rr(-235,-62,470,112,24,INK);txt("npm run try",0,16,62,GOLD,700,"center")})
   foot("Tested December 25, 2026 on one 4-core Linux computer. Hermes Agent 0.19.0 is a separate project by Nous Research with more built-in tools.",INK,.8*P(t,98,.5))}}
}
const pre=.85
export function frame(ctx,t){c=ctx;let k=0;while(k+1<starts.length&&t>=starts[k+1]-.12)k++;const n=names[k],s0=starts[k]-.12,wip=k?P(t,s0,.55):1
 const layer=(nm,which)=>{c.save();BG=nm=='lean'?'#7fcf98':look[nm][0];if(which==0){c.fillStyle=look[nm][0];c.fillRect(0,0,W,H)}if(which==1){const real=c;c=VOID;scenes[nm](t);c=real;scenes.o()}else scenes[nm](t);c.restore()}
 const org={tok:[1330,600],race:[1660,600],light:[1690,450],rule:[895,800],int:[420,700],lean:[1600,800],pers:[640,700],end:[960,500]}[n]||[960,540]
 const clip=()=>{c.beginPath();c.arc(org[0],org[1],io(wip)*2300,0,7);c.clip()}
 scenes.dim=0
 if(wip<1){layer(names[k-1],0);c.save();clip();layer(n,0);c.restore()}else layer(n,0)
 // front art of the old scene goes under the dots' flight
 if(wip<1){c.save();c.beginPath();c.rect(0,0,W,H);c.moveTo(org[0]+io(wip)*2300,org[1]);c.arc(org[0],org[1],io(wip)*2300,0,7,true);c.clip("evenodd");layer(names[k-1],1);c.restore()}
 const tr=k&&t<s0+pre+.45,ci=P(t,s0+.1,.55),cols=look[n][1].map((q,i)=>k&&ci<1?cmix(look[names[k-1]][1][i],q,Math.round(ci*12)/12):q)
 const d=()=>{const f=dots[n],g=k?dots[names[k-1]]:0,sp=cols.map(sprite);if(scenes.dim>0){const lt=look.light[1].map(sprite);if(scenes.dim>.4)for(let q=0;q<4;q++)sp[q]=lt[q]}
  for(let i=0;i<N;i++){f(i,t);let x=O.x,y=O.y,r=O.r;if(tr){const u=io(P(t,s0+r1[i]*.4,pre));if(u<1){g(i,t);const sw=Math.sin(u*3.1416)*150,a=r2[i]*6.283+u*2.5;x=mix(O.x,x,u)+Math.cos(a)*sw;y=mix(O.y,y,u)+Math.sin(a)*sw;r=mix(O.r,r,u)}}
   if(r>.15&&x>-9&&x<W+9&&y>-9&&y<H+9)c.drawImage(sp[gs[i]],x-r,y-r,2*r,2*r)}}
 d();c.save();if(wip<1)clip();layer(n,1);c.restore()}
const [,,mode,a1,a2,a3]=process.argv
if(mode=="stills"){const ts=a2.split(",").map(Number),cw=960,cols=2;const sh=createCanvas(cw*cols,Math.ceil(ts.length/cols)*540),x=sh.getContext("2d"),cv=createCanvas(W,H),q=cv.getContext("2d");const T0=Date.now();ts.forEach((t,i)=>{q.clearRect(0,0,W,H);frame(q,t);x.drawImage(cv,(i%cols)*cw,(i/cols|0)*540,cw,540)});console.log("ms/frame",(Date.now()-T0)/ts.length);fs.writeFileSync(a1,sh.toBuffer("image/png"))}
if(mode=="render"){const f0=+a2,f1=+a3,cv=createCanvas(W,H),q=cv.getContext("2d"),ff=spawn("ffmpeg",["-y","-v","error","-f","rawvideo","-pix_fmt","rgba","-s",`${W}x${H}`,"-r",""+FPS,"-i","-","-threads","1","-c:v","libx264","-preset","veryfast","-crf","16","-pix_fmt","yuv420p","-colorspace","bt709","-color_primaries","bt709","-color_trc","bt709","-vf","scale=out_color_matrix=bt709:out_range=tv",a1],{stdio:["pipe","inherit","inherit"]})
 for(let f=f0;f<f1;f++){frame(q,f/FPS);const b=Buffer.from(cv.data());if(!ff.stdin.write(b))await new Promise(r=>ff.stdin.once("drain",r))}ff.stdin.end();await new Promise(r=>ff.on("close",r))}
