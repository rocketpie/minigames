// Inline the compiled wasm engine into kajoom.html so the game stays a single self-contained page.
import { readFileSync, writeFileSync } from 'node:fs';

const b64 = readFileSync(new URL('./engine.wasm', import.meta.url)).toString('base64');
const file = new URL('./kajoom.html', import.meta.url);
let html = readFileSync(file, 'utf8');
const marker = /\/\*__KAJOOM_WASM_B64__\*\/[^\n]*|const ENGINE_WASM_B64 = '[^']*';/;
if (!marker.test(html)) throw new Error('kajoom.html: wasm marker missing');
html = html.replace(marker, `const ENGINE_WASM_B64 = '${b64}';`);
writeFileSync(file, html);
console.log(`inlined engine.wasm (${b64.length} base64 chars)`);
