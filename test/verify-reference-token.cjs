/**
 * Verify the reinserted reference-token helper in the installed copy.
 *
 * Reads the packaged lib/client.js (not the source) so this checks what the app
 * actually loads. The function is extracted by locating its body with a brace
 * counter, then exercised on real paths.
 *
 * Run: node verify-reference-token.cjs <path-to-installed-client.js>
 */
const fs = require('node:fs');

const file = process.argv[2];
if (!file) {
	console.error('usage: node verify-reference-token.cjs <client.js>');
	process.exit(2);
}
const source = fs.readFileSync(file, 'utf8');

const marker = 'function referenceToken';
const start = source.indexOf(marker);
if (start < 0) {
	console.error('referenceToken not found: this copy is still the old version');
	process.exit(1);
}
let depth = 0;
let end = -1;
for (let i = source.indexOf('{', start); i < source.length; i += 1) {
	if (source[i] === '{') depth += 1;
	else if (source[i] === '}') {
		depth -= 1;
		if (depth === 0) { end = i + 1; break; }
	}
}
const referenceToken = new Function(`${source.slice(start, end)}\nreturn referenceToken;`)();

const cases = [
	['your real file (spaces + CJK dirs)', 'F:\\1 工作\\小组培训\\CLAUDE.md'],
	['no spaces', 'F:\\a\\b.xlsx'],
	['forward slashes', 'F:/a/b.xlsx'],
	['spaces in ASCII dir', 'C:\\Program Files\\x\\y.txt'],
	['single Chinese name', 'F:\\个人资料\\简历.docx'],
];

let bad = 0;
for (const [label, input] of cases) {
	const out = referenceToken(input);
	const quoted = out.startsWith('@"');
	// Round trip: dropping the marker and unescaping quotes must give the input back.
	const back = quoted ? out.slice(2, -1).replaceAll('\\"', '"') : out.slice(1);
	const ok = back === input;
	if (!ok) bad += 1;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
	console.log(`       in : ${input}`);
	console.log(`       out: ${out}  ${quoted ? '(quoted reference)' : '(bare reference)'}`);
	if (!ok) console.log(`       !! round trip produced: ${back}`);
}

console.log(`\n${cases.length - bad}/${cases.length} verified`);
process.exit(bad === 0 ? 0 : 1);
