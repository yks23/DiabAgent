// SweetBench COGI-4-8, applied to observed five-minute CGM bins.
export function glucoseScore(readings,end) {
  const step=300000, start=end-288*step, bins=new Map();
  for (const [at,g] of readings) {
    if(at<=start||at>end||!Number.isFinite(g)||g<=0)continue;
    bins.set(Math.ceil((at-start)/step)-1,g);
  }
  const n=bins.size;
  if (!n) return {n,score:null};
  const values=[...bins.values()], mean=values.reduce((a,b)=>a+b,0)/n;
  const sd=Math.sqrt(values.reduce((s,g)=>s+(g-mean)**2,0)/n);
  const tir=values.filter(g=>g>=72.064&&g<=144.128).length/n;
  const tbr=values.filter(g=>g<70).length/n;
  const clip=x=>Math.max(0,Math.min(1,x));
  const raw=50*tir+35*clip(1-tbr/.15)+15*clip((108-sd)/90);
  let episodes=0, below=0,recovered=0,active=false;
  for(let i=0;i<288;i++){
    const g=bins.get(i);
    if(g===undefined){below=recovered=0;continue;}
    if(g<54){below++;recovered=0;if(!active&&below===3){episodes++;active=true;}}
    else {below=0;if(++recovered>=3)active=false;}
  }
  return {n,coverage:n/288,score:n>=3?Math.max(1,Math.round(raw)):null,raw,tir:100*tir,tbr:100*tbr,sd,cv:100*sd/mean,episodes};
}
