// Smoke test: speak raw MCP over stdio to codebase-memory-mcp and list tools.
const { spawn } = require('node:child_process');

const EXE = process.env.CBM_EXE || 'codebase-memory-mcp';

const child = spawn(EXE, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

let buf = '';
let phase = 0;
let stderr = '';
const timer = setTimeout(() => {
  console.error('[FAIL] timeout; stderr tail:\n' + stderr.slice(-2000));
  cleanup(2);
}, 60000);

function cleanup(code) {
  clearTimeout(timer);
  try { child.kill(); } catch {}
  process.exit(code);
}
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');

child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === 1 && phase === 0) {
      phase = 1;
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    } else if (msg.id === 2) {
      const tools = msg.result?.tools ?? [];
      console.log('[OK] server connected; tools=' + tools.length);
      console.log(tools.map((t) => '- ' + t.name + ': ' + (t.description || '').slice(0, 80)).join('\n'));
      cleanup(0);
    }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => { stderr += d; });
child.on('error', (e) => { console.error('[FAIL] spawn error: ' + e.message); cleanup(3); });
child.on('exit', (code) => { if (phase === 0) console.error('[FAIL] exited early code=' + code + '\n' + stderr.slice(-2000)); });

send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'cbm-smoke', version: '0.0.1' },
  },
});
