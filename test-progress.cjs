const assert=require('assert');
const {parse}=require('./dist/progress.js');
// Nothing to read: no figure.
assert.strictEqual(parse(''),null);assert.strictEqual(parse('$ pv-migrate --source data\ntime=… level=info msg="Attempting migration"'),null);
// rsync's own line for the whole transfer, as the copy Pod prints it (carriage returns between updates).
let p=parse('pgdata/base/16384/16401.1\n  2,132,194,076  19%   14.35MB/s    0:09:57\r  2,157,327,132  19%   10.99MB/s    0:03:07 (xfr#344, to-chk=1014/1363)\npgdata/base/16384/16401.2\n');
// The time on a finished file's line is how long that file took, so the time left is worked out from the speed.
{const total=Math.round(2157327132*100/19);assert.deepStrictEqual(p,{percent:19,bytesPerSecond:10990000,bytes:2157327132,total,secondsLeft:Math.round((total-2157327132)/10990000)});}
// While a file is being sent, rsync's own estimate for the whole transfer is used.
assert.strictEqual(parse('  1,066,840,860   9%    2.99MB/s    0:53:29').secondsLeft,53*60+29);
// What pv-migrate v3.7 writes to a file at debug level: the log's time of day, the rsync line, then its own figures.
p=parse('07:27:20 INF    🏃 Job pod is running pod=x node=n\n07:29:01 DBG     1,066,840,860   9%    2.99MB/s    0:53:29 progress.transferred=1066840860 progress.total=11853787333 progress.percentage=9\n');
assert.deepStrictEqual(p,{percent:9,bytesPerSecond:2990000,bytes:1066840860,total:11853787333,secondsLeft:53*60+29});
p=parse('07:29:02 DBG   2,157,327,132  19%   10.99MB/s    0:03:07 (xfr#344, to-chk=1014/1363) progress.transferred=2157327132 progress.total=11354353326 progress.percentage=19');
assert.deepStrictEqual(p,{percent:19,bytesPerSecond:10990000,bytes:2157327132,total:11354353326,secondsLeft:Math.round((11354353326-2157327132)/10990000)});
// Where the copy's Pods run, from the beginning of the same log.
const {nodes}=require('./dist/progress.js');
assert.deepStrictEqual(nodes('07:27:17 INF       🏃 sshd pod is ready pod=pv-migrate-c8-dest-sshd-7686 namespace=pgtest node=target-np-1 image=i mounts=data-pg-0:/dest\n07:27:20 INF    🏃 Job pod is running pod=pv-migrate-c8-src-rsync-mw6kj node=source-np-2\n'),{source:'source-np-2',target:'target-np-1'});
assert.deepStrictEqual(nodes('07:27:04 INF 🚁 Trying strategy strategy=loadbalancer'),{});
// A progress bar written to a file, with colour codes.
p=parse('\u001b[32m📂 Copying data...\u001b[0m  42% |████      | (4.6 GB/11 GB, 23 MB/s) [3m20s:4m38s]');
assert.deepStrictEqual(p,{percent:42,bytesPerSecond:23000000,bytes:4600000000,total:11000000000,secondsLeft:Math.round((11e9-4.6e9)/23e6)});
// A structured log line: only what is there is taken.
assert.deepStrictEqual(parse('time="2027-01-01T10:00:00Z" level=info msg="Copying data" progress="73%"'),{percent:73});
assert.deepStrictEqual(parse('{"level":"info","msg":"progress","percentage":"100%","transferred":"10 GiB of 10 GiB"}'),{percent:100,bytes:10*1024**3,total:10*1024**3});
// The newest line wins; a line without a percentage after it does not hide it.
assert.strictEqual(parse('  1,000  5%  1.00MB/s  0:10:00\n  9,000  45%  1.00MB/s  0:05:00\nsome file name\n').percent,45);
// Not a percentage of the copy: out of range, or no figure at all.
assert.strictEqual(parse('load 250% cpu'),null);assert.strictEqual(parse('speedup is 1.00'),null);
// Only the end of a long log is read.
assert.strictEqual(parse('  1,000  5%  1.00MB/s  0:10:00\n'+'x'.repeat(20000)),null);
console.log('progress ok');
