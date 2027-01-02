(function(root){
'use strict';
/*
 * How far a running copy is, read from the end of its log. The copy tool passes on what rsync reports
 * about the whole transfer: a percentage, and usually the amount sent, the speed and the time left.
 * What it writes differs between versions and between a terminal and a file, so this reads any line
 * that carries a percentage and takes from it what it recognises. No line, no figure: the caller then
 * shows only how long the copy has been running.
 */
const UNIT={B:1,KB:1e3,MB:1e6,GB:1e9,TB:1e12,KIB:1024,MIB:1024**2,GIB:1024**3,TIB:1024**4};
const amount=(n,u)=>{const f=UNIT[String(u).toUpperCase()],v=Number(String(n).replace(/,/g,''));return f&&Number.isFinite(v)?Math.round(v*f):null;};
const SPEED=/([\d.,]+)\s*([kKMGT]i?B)\s*\/\s*s/,OF=/([\d.,]+)\s*([kKMGT]i?B)\s*(?:\/|of)\s*([\d.,]+)\s*([kKMGT]i?B)(?!\s*\/\s*s)/,RAW=/(?:^|\s)(\d{1,3}(?:,\d{3})+|\d{4,})\s+\d{1,3}%/,ETA=/(?:^|[\s(])(\d{1,3}):(\d{2}):(\d{2})(?:$|[\s)])/,PERCENT=/(?:^|[^\d.])(\d{1,3})(?:\.\d+)?\s?%/;

const STAMP=/^\s*(?:\d{4}-\d\d-\d\d[T ])?\d{1,2}:\d\d:\d\d(?:\.\d+)?\s*(?:[A-Z]{3,5}\b)?/,ATTR=name=>new RegExp('progress\\.'+name+'=(\\d+)');

/** parse(text) -> {percent, bytes?, total?, bytesPerSecond?, secondsLeft?} or null. `text` is the end of the log. */
function parse(text){
 const lines=String(text||'').slice(-16384).split(/[\r\n]+/);
 for(let i=lines.length-1;i>=0;i--){
  // The log's own time of day is not the time left, so it is taken off before anything is read.
  const whole=lines[i].replace(/\u001b\[[0-9;]*[A-Za-z]/g,''),line=whole.replace(STAMP,' '),m=PERCENT.exec(line);
  if(!m)continue;
  const percent=Number(m[1]);if(!(percent>=0&&percent<=100))continue;
  const out={percent},s=SPEED.exec(line),of=OF.exec(line),raw=RAW.exec(line);
  // rsync ends a file's line with the time that file took, "(xfr#…)": that one is not the time left either.
  const eta=/xfr#/.test(line)?null:ETA.exec(line),sent=ATTR('transferred').exec(line),all=ATTR('total').exec(line);
  if(s){const v=amount(s[1],s[2]);if(v!==null)out.bytesPerSecond=v;}
  if(sent&&all&&Number(all[1])>=Number(sent[1])&&Number(all[1])>0){out.bytes=Number(sent[1]);out.total=Number(all[1]);}
  else if(of){const a=amount(of[1],of[2]),b=amount(of[3],of[4]);if(a!==null&&b!==null&&b>=a){out.bytes=a;out.total=b;}}
  else if(raw){const a=Number(raw[1].replace(/,/g,''));if(Number.isFinite(a)){out.bytes=a;if(percent>0)out.total=Math.round(a*100/percent);}}
  if(eta)out.secondsLeft=Number(eta[1])*3600+Number(eta[2])*60+Number(eta[3]);
  else if(out.total&&out.bytes!==undefined&&out.bytesPerSecond)out.secondsLeft=Math.round((out.total-out.bytes)/out.bytesPerSecond);
  return out;
 }
 return null;
}

const POD=/(sshd pod is ready|Job pod is running)\b.*?\bpod=(\S+).*?\bnode=(\S+)/;
/**
 * nodes(text) -> {source?, target?}: the nodes the copy's Pods run on, as the copy tool names them when
 * they start. `text` is the beginning of the log. The engine pushes, so rsync runs on the source and sshd
 * receives on the target.
 */
function nodes(text){
 const out={};
 for(const line of String(text||'').slice(0,65536).split(/[\r\n]+/)){const m=POD.exec(line);if(m)out[m[1].startsWith('sshd')?'target':'source']=m[3].slice(0,253);}
 return out;
}
root.MigrationProgress={parse,nodes};if(typeof module!=='undefined')module.exports=root.MigrationProgress;
})(typeof window!=='undefined'?window:globalThis);
