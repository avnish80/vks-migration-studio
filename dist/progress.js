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

/** parse(text) -> {percent, bytes?, total?, bytesPerSecond?, secondsLeft?} or null. `text` is the end of the log. */
function parse(text){
 const lines=String(text||'').slice(-16384).split(/[\r\n]+/);
 for(let i=lines.length-1;i>=0;i--){
  const line=lines[i].replace(/\u001b\[[0-9;]*[A-Za-z]/g,''),m=PERCENT.exec(line);
  if(!m)continue;
  const percent=Number(m[1]);if(!(percent>=0&&percent<=100))continue;
  const out={percent},s=SPEED.exec(line),of=OF.exec(line),raw=RAW.exec(line),eta=ETA.exec(line);
  if(s){const v=amount(s[1],s[2]);if(v!==null)out.bytesPerSecond=v;}
  if(of){const a=amount(of[1],of[2]),b=amount(of[3],of[4]);if(a!==null&&b!==null&&b>=a){out.bytes=a;out.total=b;}}
  else if(raw){const a=Number(raw[1].replace(/,/g,''));if(Number.isFinite(a)){out.bytes=a;if(percent>0)out.total=Math.round(a*100/percent);}}
  if(eta)out.secondsLeft=Number(eta[1])*3600+Number(eta[2])*60+Number(eta[3]);
  else if(out.total&&out.bytes!==undefined&&out.bytesPerSecond)out.secondsLeft=Math.round((out.total-out.bytes)/out.bytesPerSecond);
  return out;
 }
 return null;
}
root.MigrationProgress={parse};if(typeof module!=='undefined')module.exports=root.MigrationProgress;
})(typeof window!=='undefined'?window:globalThis);
