#!/usr/bin/env node
// The friend-facing setup page: invite code → Gemini key → QR code, in a browser instead of a
// terminal, so it works the same in the Claude Code desktop app's browser panel, on Mac and
// Windows. The voice-setup skill starts it; secrets go from the page straight to this computer
// (never through the chat).
//
//   node bin/setup-page.mjs              http://127.0.0.1:4777 (port: VOICE_SETUP_PORT)
//   node bin/setup-page.mjs --practice   walk through it without touching a real bridge:
//                                        scratch folder, no tunnel, the Gemini key isn't checked
//
// Each step runs the matching script (join.mjs, set-gemini-key.mjs, pair.mjs) with the secret on
// stdin. Started by the Underboss plugin (VOICE_MANAGER = its plugin/scripts/voice.mjs), the page also
// starts the background service itself once the invite and key are in, and after a phone has
// signed in it stays as Underboss's status page: running here, reachable from the phone, Claude's
// helper, phones signed in. Only reachable from this computer: it listens on 127.0.0.1, checks the Host header, and
// writes need a custom header, which a web page elsewhere can't send without a CORS preflight.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeUrl } from './port.mjs'

const bin = path.dirname(fileURLToPath(import.meta.url))
const practice = process.argv.includes('--practice')
const root = practice ? fs.mkdtempSync(path.join(os.tmpdir(), 'voice-setup-practice-')) : path.resolve(bin, '..')
const PORT = Number(process.env.VOICE_SETUP_PORT ?? 4777)
const MANAGER = process.env.VOICE_MANAGER ?? ''

function run(script, args = [], input = '') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(bin, script), ...args, ...(practice ? ['--dry-run'] : [])], {
      env: { ...process.env, VB_ROOT: root },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim(), err: err.trim() }))
    child.stdin.end(input)
  })
}

// Which steps are done. Values are never sent to the page, only whether they're set.
function envValue(key) {
  try {
    const line = fs.readFileSync(path.join(root, 'server', '.env'), 'utf8').split('\n').find((l) => l.startsWith(`${key}=`))
    return line?.slice(key.length + 1).trim() ?? ''
  } catch {
    return ''
  }
}
const answers = async (url, ms = 1500) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok
  } catch {
    return false
  }
}
// The bridge's own view (local token): coordinator state and phone sign-ins.
async function bridgeStatus() {
  try {
    const token = fs.readFileSync(path.join(root, 'storage', 'local-token'), 'utf8').trim()
    const r = await fetch(bridgeUrl('/local/status'), { headers: { 'X-Local-Token': token }, signal: AbortSignal.timeout(2000) })
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}
// Claude Code's command-line tool, which the coordinator runs on: found and signed in?
let claudeCache = { at: 0, value: null }
function claudeStatus() {
  if (Date.now() - claudeCache.at < 30_000) return claudeCache.value
  const bin = envValue('CLAUDE_BIN')
  let value = { found: false, signedIn: false }
  if (bin && fs.existsSync(bin)) {
    value = { found: true, signedIn: false }
    try {
      const out = execFileSync(bin, ['auth', 'status'], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
      value.signedIn = /"loggedIn"\s*:\s*true/.test(out)
    } catch {}
  }
  claudeCache = { at: Date.now(), value }
  return value
}
// Is the background service loaded in launchd? The page only ever starts Underboss when it isn't: a
// slow health answer from a busy bridge (a call starting) must never restart it. On 2026-12-09
// 22:20 it did: one health check timed out 4 s into his call, the page re-installed the service,
// which killed the bridge mid-call, and launchd refused the reload that followed.
const LABEL = process.env.VOICE_LABEL || 'app.voice.bridge'
function serviceLoaded() {
  if (process.platform === 'win32') {
    // Windows (bin/win-service.mjs): is the service's supervisor alive?
    try {
      const home = process.env.VOICE_HOME || path.join(os.homedir(), '.voice')
      process.kill(JSON.parse(fs.readFileSync(path.join(home, 'run', `${LABEL}.json`), 'utf8')).supervisor, 0)
      return true
    } catch (e) {
      return e?.code === 'EPERM'
    }
  }
  if (process.platform !== 'darwin') return null
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore', timeout: 5000 })
    return true
  } catch {
    return false
  }
}
let starting = null // the service is being started from this page
let startError = ''
async function status() {
  const origin = envValue('PUBLIC_ORIGIN')
  const bridge = practice || (await answers(bridgeUrl('/healthz'), 4000))
  const service = practice || !MANAGER ? null : serviceLoaded()
  // Voice credit (2026-12-11): join.mjs wrote the Underboss relay settings, so speech runs on the Underboss server
  // and no key of their own is needed (the relay settings take over every Gemini and OpenAI call).
  const credit = envValue('VOICE_RELAY_URL').length > 0 && envValue('VOICE_RELAY_TOKEN').length > 0
  const s = { practice, managed: Boolean(MANAGER), origin, invite: /^https:\/\//.test(origin), gemini: credit || envValue('GEMINI_API_KEY').length > 0, credit, bridge, service, starting: Boolean(starting), startError }
  if (practice || !bridge) return s
  const [remote, local] = await Promise.all([origin ? answers(`${origin}/healthz`, 5000) : false, bridgeStatus()])
  return { ...s, remote, coordinator: local?.coordinator?.status ?? 'unknown', paired: local?.paired ?? { count: 0, lastAt: null }, claude: claudeStatus() }
}

// The plugin's manager starts the background service (LaunchAgent) and waits for it to answer.
function startService() {
  if (starting) return starting
  if (serviceLoaded()) return Promise.resolve(true) // already running (maybe busy): never restart it from here
  startError = ''
  starting = new Promise((resolve) => {
    const child = spawn(process.execPath, [MANAGER, 'start'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => {
      if (code !== 0) startError = lastLine(out).replace(/^✗ /, '') || 'Underboss did not start.'
      starting = null
      resolve(code === 0)
    })
  })
  return starting
}

const lastLine = (s) => s.split('\n').filter(Boolean).pop() ?? ''

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN' })
    res.end(type === 'application/json' ? JSON.stringify(body) : body)
  }
  const host = req.headers.host ?? ''
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return send(403, { error: 'Local only' })

  if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) return send(200, PAGE, 'text/html; charset=utf-8')
  if (req.method === 'GET' && req.url === '/api/status') return send(200, await status())
  if (req.method !== 'POST' || req.headers['x-voice-setup'] !== '1') return send(404, { error: 'Not found' })

  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > 10_000) return send(413, { error: 'Too long' })
  }
  let input = {}
  try {
    input = JSON.parse(body || '{}')
  } catch {}

  if (req.url === '/api/invite') {
    const r = await run('join.mjs', [], String(input.code ?? '').trim())
    return send(r.ok ? 200 : 400, r.ok ? { ok: true, message: lastLine(r.out) } : { error: lastLine(r.err) || 'That invite code did not work.' })
  }
  if (req.url === '/api/gemini') {
    const r = await run('set-gemini-key.mjs', [], String(input.key ?? '').trim())
    return send(r.ok ? 200 : 400, r.ok ? { ok: true } : { error: lastLine(r.err) || 'That key did not work.' })
  }
  if (req.url === '/api/start') {
    if (!MANAGER || practice) return send(400, { error: 'Start Underboss from the chat (Claude does this step).' })
    const st = await status()
    if (!st.invite || !st.gemini) return send(400, { error: 'Do steps 1 and 2 first.' })
    startService()
    return send(202, { ok: true })
  }
  if (req.url === '/api/claude-login') {
    // Claude Code's own sign-in (it opens the browser); the coordinator runs on it.
    const bin = envValue('CLAUDE_BIN')
    if (!bin || !fs.existsSync(bin)) return send(400, { error: "Claude Code's command-line tool isn't installed. Run the Underboss setup again." })
    const child = spawn(bin, ['auth', 'login'], { env: process.env, detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    claudeCache.at = 0
    return send(202, { ok: true })
  }
  if (req.url === '/api/pair') {
    const r = await run('pair.mjs', ['--json'])
    if (!r.ok) return send(400, { error: lastLine(r.err) || 'Could not make a pairing code.' })
    return send(200, JSON.parse(r.out))
  }
  send(404, { error: 'Not found' })
})

server.listen(PORT, '127.0.0.1', () => {
  // Its own pid, so the plugin's manager can stop it however it was started (on Windows through Task Scheduler).
  if (MANAGER && process.env.VOICE_HOME) fs.writeFileSync(path.join(process.env.VOICE_HOME, 'page.pid'), String(process.pid))
  console.log(`Underboss setup page: http://127.0.0.1:${PORT}${practice ? `   (practice mode, scratch folder ${root})` : ''}`)
})
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy: is the setup page already open?` : e.message)
  process.exit(1)
})

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Underboss</title><style>
:root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--text:#111;--muted:#6e6e73;--line:#e5e5ea;--accent:#000;--ink:#fff;--ok:#1f9d55;--bad:#d70015;--warn:#b25000}
@media (prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--text:#f5f5f7;--muted:#98989d;--line:#2c2c2e;--accent:#fff;--ink:#000;--ok:#30d158;--bad:#ff453a;--warn:#ff9f0a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 -apple-system,system-ui,"Segoe UI",sans-serif}
main{max-width:520px;margin:0 auto;padding:32px 16px 48px}h1{font-size:28px;margin:0 0 4px}.sub{color:var(--muted);margin:0 0 24px}
.practice{background:#ffcc00;color:#000;border-radius:10px;padding:8px 12px;margin-bottom:16px;font-size:14px}
.step{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;margin-bottom:12px}
.head{display:flex;align-items:center;gap:12px}.num{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:14px;border:1.5px solid var(--muted);color:var(--muted);flex:none}
.done .num{background:var(--ok);border-color:var(--ok);color:#fff}.head h2{font-size:17px;margin:0;flex:1}.state{font-size:13px;color:var(--muted)}
.body{margin-top:12px}.body p{margin:0 0 10px;color:var(--muted);font-size:15px}.locked .body{display:none}.done .body{display:none}
input{width:100%;font:inherit;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--text)}
button{margin-top:10px;width:100%;font:inherit;font-weight:600;padding:12px;border:0;border-radius:12px;background:var(--accent);color:var(--ink);cursor:pointer}
button.quiet{background:transparent;color:var(--text);border:1px solid var(--line)}
button:disabled{opacity:.5;cursor:default}.err{color:var(--bad);font-size:14px;margin-top:8px}a{color:inherit}
.qr{background:#fff;border-radius:16px;padding:14px;width:min(300px,80vw);margin:6px auto 12px}.qr svg{display:block;width:100%;height:auto}
code{font:600 18px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.03em}.center{text-align:center}
.big{display:flex;align-items:center;gap:12px;margin-bottom:6px}.dot{width:14px;height:14px;border-radius:50%;background:var(--muted);flex:none}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}.dot.warn{background:var(--warn)}.big h2{margin:0;font-size:22px}
.row{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line)}.row:first-child{border-top:0}
.row .dot{margin-top:5px;width:10px;height:10px}.row b{display:block;font-weight:600}.row span{color:var(--muted);font-size:14px}
</style></head><body><main>
<div id="practice" class="practice" hidden>Practice mode: nothing real is changed.</div>
<div id="setup">
<h1>Set up Underboss</h1><p class="sub">A few steps. Your codes and key stay on this computer.</p>

<section class="step" id="s1"><div class="head"><div class="num">1</div><h2>Invite code</h2><span class="state"></span></div>
<div class="body"><p>Type the invite code from your invite page (it looks like <b>K7P-4QX</b>).</p>
<input id="invite" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="K7P-4QX"><button id="b1">Connect</button><div class="err" id="e1"></div></div></section>

<section class="step" id="s2"><div class="head"><div class="num">2</div><h2>Gemini key</h2><span class="state"></span></div>
<div class="body"><p id="credit" hidden>Not needed: voice, speech and transcription run on the Underboss server and use your Underboss voice credit. You can see it on your invite page.</p><div id="ownkey"><p>Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a>, click <b>Create API key</b>, copy it and paste it here. It's checked with Google, then saved only on this computer.</p>
<input id="key" type="password" autocomplete="off" placeholder="AIza…"><button id="b2">Save key</button><div class="err" id="e2"></div></div></div></section>

<section class="step" id="s3"><div class="head"><div class="num">3</div><h2>Connect your phone</h2><span class="state"></span></div>
<div class="body"><p id="wait">Starting Underboss on this computer…</p><button id="bstart" hidden>Try again</button>
<div id="pair" hidden><div class="qr" id="qr"></div><p class="center">Scan with your phone camera and tap <b>Open in Underboss</b>.<br>Or type this code in the app:</p>
<p class="center"><code id="code"></code></p><p class="center" id="left"></p><button id="b3" class="quiet">New code</button></div><div class="err" id="e3"></div></div></section>
</div>

<div id="dash" hidden>
<h1>Underboss</h1><p class="sub" id="where"></p>
<section class="step"><div class="big"><div class="dot" id="overall"></div><h2 id="headline"></h2></div>
<div id="rows"></div><button id="bpair" class="quiet">Connect another phone</button>
<div id="pair2" hidden><div class="qr" id="qr2"></div><p class="center">Scan with the phone's camera, or type <code id="code2"></code> in the app.</p><p class="center" id="left2"></p></div>
<div class="err" id="e4"></div></section>
</div>
</main><script>
const $=(id)=>document.getElementById(id);let st={},pair=null,shownAt=0,autoStarted=false;
const post=(url,body)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Voice-Setup':'1'},body:JSON.stringify(body||{})}).then(async r=>{const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Something went wrong.');return j});
function mark(id,state,text){const s=$(id);s.classList.toggle('done',state==='done');s.classList.toggle('locked',state==='locked');s.querySelector('.state').textContent=text||''}
const ago=(t)=>{const m=Math.round((Date.now()-t)/60000);return m<1?'just now':m<60?m+' min ago':m<1440?Math.round(m/60)+' h ago':Math.round(m/1440)+' days ago'};
function row(state,title,detail,extra){return '<div class="row"><div class="dot '+state+'"></div><div><b>'+title+'</b><span>'+detail+'</span>'+(extra||'')+'</div></div>'}
function showCode(p,qr,code,box){pair=p;$(qr).innerHTML=p.svg;$(code).textContent=p.code;$(box).hidden=false;$('wait').hidden=true;shownAt=Date.now()}
async function newCode(qr,code,box,err){try{showCode(await post('/api/pair'),qr,code,box);$(err).textContent=''}catch(e){$(err).textContent=e.message}}
function dash(){
  const paired=st.paired&&st.paired.count>0,coord=st.coordinator,cl=st.claude||{};
  const rows=[
    row(st.bridge?'ok':'bad','Running on this computer',st.bridge?'Starts by itself when you log in.':'Not answering. Ask Claude on this computer to check Underboss.'),
    row(st.remote?'ok':'bad','Reachable from your phone',st.remote?st.origin.replace('https://',''):'Not reachable at '+st.origin.replace('https://','')+' yet. The tunnel can take a minute.'),
    row(!cl.found?'bad':!cl.signedIn?'warn':coord==='ready'?'ok':'warn','Claude helper',!cl.found?'Claude Code’s command-line tool is missing.':!cl.signedIn?'Needs you to sign in to Claude once.':coord==='ready'?'Ready to pass your words to your Claude sessions.':'Starting ('+coord+')…',cl.found&&!cl.signedIn?'<button id="blogin">Sign in to Claude</button>':''),
    row(paired?'ok':'warn','Phone',paired?'Signed in '+ago(st.paired.lastAt)+(st.paired.count>1?' · '+st.paired.count+' sign-ins':''):'No phone signed in yet.'),
  ];
  const good=st.bridge&&st.remote&&cl.signedIn&&coord==='ready'&&paired;
  $('overall').className='dot '+(good?'ok':st.bridge?'warn':'bad');
  $('headline').textContent=good?'Underboss is working':st.bridge?'Underboss needs a look':'Underboss is not running';
  $('where').textContent='Your Underboss at '+st.origin.replace('https://','');
  $('rows').innerHTML=rows.join('');
  const b=$('blogin');if(b)b.onclick=async()=>{b.disabled=true;try{await post('/api/claude-login');b.textContent='Finish signing in, in your browser'}catch(e){$('e4').textContent=e.message}};
}
async function refresh(){
  st=await fetch('/api/status').then(r=>r.json());$('practice').hidden=!st.practice;
  const paired=st.paired&&st.paired.count>0;
  if(st.bridge&&paired&&!st.practice){
    // A phone signed in with the code on screen: switch to the status view.
    if(pair&&st.paired.lastAt>=shownAt-2000){pair=null;$('pair').hidden=true;$('pair2').hidden=true}
    if(!pair||$('dash').hidden===false){$('setup').hidden=true;$('dash').hidden=false;dash();return}
  }
  mark('s1',st.invite?'done':'open',st.invite?st.origin.replace('https://',''):'');
  mark('s2',st.gemini?'done':st.invite?'open':'locked',st.credit?'Included':st.gemini?'Saved':'');$('credit').hidden=!st.credit;$('ownkey').hidden=!!st.credit;
  const ready=st.invite&&st.gemini;mark('s3',ready?'open':'locked',ready&&!st.bridge?'Starting…':'');
  $('wait').hidden=!ready||(st.bridge&&pair);$('bstart').hidden=!(ready&&!st.bridge&&st.startError);
  $('wait').textContent=st.bridge?'Making your sign-in code…':st.startError?st.startError:st.managed?'Starting Underboss on this computer… (about a minute)':'Starting Underboss on this computer… (Claude is doing this in the chat.)';
  if(ready&&!st.bridge&&st.managed&&st.service===false&&!st.starting&&!st.startError&&!autoStarted){autoStarted=true;post('/api/start').catch(e=>{$('e3').textContent=e.message})}
  if(ready&&st.bridge&&!pair)newCode('qr','code','pair','e3');
}
async function step(btn,err,fn){$(err).textContent='';$(btn).disabled=true;try{await fn();await refresh()}catch(e){$(err).textContent=e.message}finally{$(btn).disabled=false}}
$('b1').onclick=()=>step('b1','e1',async()=>{await post('/api/invite',{code:$('invite').value});$('invite').value=''});
$('b2').onclick=()=>step('b2','e2',async()=>{await post('/api/gemini',{key:$('key').value});$('key').value=''});
$('bstart').onclick=()=>step('bstart','e3',async()=>{await post('/api/start')});
$('b3').onclick=()=>newCode('qr','code','pair','e3');
$('bpair').onclick=()=>newCode('qr2','code2','pair2','e4');
setInterval(()=>{if(!pair)return;const s=Math.max(0,Math.round((pair.expiresAt-Date.now())/1000));const t=s?'Works once · expires in '+Math.floor(s/60)+':'+String(s%60).padStart(2,'0'):'Expired. Tap New code.';$('left').textContent=t;$('left2').textContent=t},1000);
// /underboss:setup CODE opens this page with ?code=: fill it in and connect once by itself.
const given=new URLSearchParams(location.search).get('code');let autoTried=false;
if(given)$('invite').value=given;
async function autoConnect(){await refresh();if(given&&!autoTried&&!$('s1').classList.contains('done')){autoTried=true;$('b1').click()}}
autoConnect();setInterval(refresh,3000);
</script></body></html>`
