import fs from 'node:fs';
import zlib from 'node:zlib';
for (const mic of [1, 2]) {
  const b = zlib.gzipSync(fs.readFileSync(`${process.env.PROBE}/mic${mic}.wav`)).toString('base64');
  for (let i = 0; i < b.length; i += 4000) console.log(`WAV${mic} ${b.slice(i, i + 4000)}`);
}
