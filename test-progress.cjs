const assert=require('assert');
const {parse}=require('./dist/progress.js');
// Nothing to read: no figure.
assert.strictEqual(parse(''),null);assert.strictEqual(parse('$ pv-migrate --source data\ntime=… level=info msg="Attempting migration"'),null);
// rsync's own line for the whole transfer, as the copy Pod prints it (carriage returns between updates).
let p=parse('pgdata/base/16384/16401.1\n  2,132,194,076  19%   14.35MB/s    0:09:57\r  2,157,327,132  19%   10.99MB/s    0:03:07 (xfr#344, to-chk=1014/1363)\npgdata/base/16384/16401.2\n');
assert.deepStrictEqual(p,{percent:19,bytesPerSecond:10990000,bytes:2157327132,total:Math.round(2157327132*100/19),secondsLeft:187});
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
