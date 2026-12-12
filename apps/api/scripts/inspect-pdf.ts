/** Debug helper: prints parsed blocks and chunks for a PDF. Usage: tsx scripts/inspect-pdf.ts <file> */
import { readFile } from 'node:fs/promises';
import { chunkBlocks } from '../src/modules/rag/chunker.js';
import { parsePdf } from '../src/modules/rag/parser.js';

const file = process.argv[2];
if (!file) throw new Error('usage: inspect-pdf <file>');
let t = Date.now();
const parsed = await parsePdf(new Uint8Array(await readFile(file)), 1000);
console.error(`parse ${Date.now() - t}ms, ${parsed.blocks.length} blocks`);
for (const b of parsed.blocks) if (b.type === 'table') console.log(JSON.stringify(b));
t = Date.now();
const chunks = chunkBlocks(parsed.blocks, { maxTokens: 800, overlapTokens: 120 });
console.error(`chunk ${Date.now() - t}ms`);
for (const c of chunks) {
  console.log(`--- chunk ${c.index} pages ${c.pageStart}-${c.pageEnd} tokens ${c.tokenCount}\n${c.content.slice(-700)}`);
}
