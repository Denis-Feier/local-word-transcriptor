// Temporary: the noisy room also saves what the server got from each mic.
import fs from 'node:fs';
const p = 'test/room/run.ts';
let s = fs.readFileSync(p, 'utf8').replaceAll('\r\n', '\n');
const at = s.indexOf("const noisy = () =>");
const put = (a, b) => { const i = s.indexOf(a, at); if (i < 0) throw new Error(a); s = s.slice(0, i) + b + s.slice(i + a.length); };
put('  await app.start();\n', "  await app.page.locator('#saveAudio').click();\n  await app.start();\n");
put('  await app.stop();\n', "  await app.stop();\n  await sleep(1000);\n  for (const [name, file] of Object.entries(app.files())) if (/-mic\\d\\.wav$/.test(name)) fs.copyFileSync(file as string, path.join(process.env.PROBE as string, name.replace(/^.*-(mic\\d\\.wav)$/, '$1')));\n");
fs.writeFileSync(p, s);
