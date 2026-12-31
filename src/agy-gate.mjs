// Run by agy before every tool call. During a web search (first argument 1) its search tool may ask for permission, which
// cli-providers.mjs then answers. Everything else is refused, and so is a question that cannot be read.
let answer = { decision: 'deny', reason: 'Tools are disabled in Gift Scout.' };
try {
  let asked = ''; process.stdin.setEncoding('utf8'); for await (const part of process.stdin) asked += part;
  if (process.argv[2] === '1' && JSON.parse(asked).toolCall.name === 'search_web') answer = { decision: 'ask' };
} catch { /* refused */ }
process.stdout.write(JSON.stringify(answer));
