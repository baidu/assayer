import { createServer } from 'node:http';
import { registerBuiltinStrategies } from './strategies/index.js';
import { listIters, suggestIters } from './select.js';
import { runIter } from './runIter.js';
import { loadIterFile, toGraphView } from '@assayer/shared';

// 极简 iter demo 服务:把 evo iter 的 list/suggest/graph/run 暴露成 HTTP,供页面/curl 看真实效果。
// 仅本地 demo 用,不做鉴权。

function json(res: import('node:http').ServerResponse, code: number, body: unknown): void {
  const s = JSON.stringify(body, null, 2);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(s);
}

const HOME = `<!doctype html><meta charset=utf-8><title>Assayer · iter runtime</title>
<style>
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 system-ui,Segoe UI,Roboto,sans-serif;color:#1c2330;background:#f6f7f9}
header{padding:12px 18px;background:#0f172a;color:#fff;display:flex;gap:14px;align-items:baseline}
header h1{font-size:15px;margin:0;font-weight:600}
header .api{font-size:11px;color:#94a3b8}
#wrap{display:flex;height:calc(100vh - 47px)}
#side{width:260px;border-right:1px solid #e2e8f0;background:#fff;overflow:auto;padding:12px}
#side h3{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#64748b;margin:4px 0 10px}
.it{padding:8px 10px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:8px;cursor:pointer}
.it:hover{border-color:#6366f1}
.it.on{border-color:#6366f1;background:#eef2ff}
.it b{display:block;font-size:13px}
.it small{color:#64748b}
.tag{display:inline-block;font-size:10px;padding:1px 6px;border-radius:999px;background:#e2e8f0;margin-top:4px}
.tag.ung{background:#fee2e2;color:#991b1b}
.tag.bad{background:#fef3c7;color:#92400e}
#main{flex:1;display:flex;flex-direction:column;overflow:hidden}
#intentbar{padding:10px 14px;background:#fff;border-bottom:1px solid #e2e8f0;display:flex;gap:8px}
#intentbar input{flex:1;padding:7px 10px;border:1px solid #cbd5e1;border-radius:8px;font:inherit}
button{padding:7px 12px;border:0;border-radius:8px;background:#6366f1;color:#fff;cursor:pointer;font:inherit}
button.ghost{background:#e2e8f0;color:#1c2330}
#bodyrow{flex:1;display:flex;overflow:hidden}
#graphpane{flex:1;overflow:auto;padding:16px;background:#f6f7f9}
#right{width:340px;border-left:1px solid #e2e8f0;background:#fff;overflow:auto;padding:14px;display:none}
#right h3{font-size:12px;color:#64748b;margin:0 0 8px}
#empty{color:#94a3b8;text-align:center;padding:70px 20px}
pre{background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;font-size:12px;white-space:pre-wrap}
svg text{font:12px system-ui}
</style>
<header><h1>Assayer · .iter runtime</h1><span class=api>Open any directory → chat → pick an iter → the workflow and files load together</span></header>
<div id=wrap>
 <div id=side><h3>Available iters</h3><div id=list></div></div>
 <div id=main>
  <div id=intentbar>
   <input id=intent placeholder="Describe the task (e.g. improve this prompt / fix a bug / iterate on an agent)…">
   <button onclick=suggest()>Suggested iters</button>
  </div>
  <div id=bodyrow>
   <div id=graphpane><div id=empty>Pick an iter on the left, or describe the task and let the system suggest one.<br>After loading, the workflow graph appears here (solid = forward, red dashed = retry / loop) and the run and file panels open on the right.</div></div>
   <div id=right>
    <h3>Run / files</h3>
    <div style="margin-bottom:10px">
     <label><input type=checkbox id=live> live (real run)</label>
     <label style="margin-left:10px"><input type=checkbox id=ung> allowUngoverned</label>
    </div>
    <input id=args placeholder="args (space-separated, optional)" style="width:100%;padding:6px;border:1px solid #cbd5e1;border-radius:6px;margin-bottom:8px">
    <div style="display:flex;gap:8px">
     <button onclick=dryRun()>Run</button>
     <button class=ghost onclick="document.getElementById('out').textContent=''">Clear</button>
    </div>
    <pre id=out style="margin-top:10px;min-height:60px"></pre>
   </div>
  </div>
 </div>
</div>
<script>
var S={iters:[],cur:null};
function $(id){return document.getElementById(id);}
function esc(s){return String(s).replace(/[&<>]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c];});}
function jget(u){return fetch(u).then(function(r){return r.json();});}
function renderList(ranked){
  var order=ranked||S.iters;
  $('list').innerHTML=order.map(function(e){
    var tags='<span class=tag>'+esc(e.artifactClass||'?')+'</span>';
    if(e.ungoverned)tags+=' <span class="tag ung">ungoverned</span>';
    if(e.ok===false)tags+=' <span class="tag bad">invalid</span>';
    if(e.score!=null)tags+=' <span class=tag>match '+e.score+'</span>';
    var on=e.id===S.cur?' on':'';
    return '<div class="it'+on+'" data-id="'+esc(e.id)+'"><b>'+esc(e.id)+'</b><small>'+esc(e.name||e.reason||'')+'</small><br>'+tags+'</div>';
  }).join('');
}
function suggest(){
  var intent=$('intent').value.trim();if(!intent){renderList();return;}
  jget('/api/suggest?intent='+encodeURIComponent(intent)).then(renderList);
}
function pick(id){
  S.cur=id;renderList();
  jget('/api/graph?iter='+encodeURIComponent(id)).then(function(g){
    if(g.error){$('graphpane').innerHTML='<div id=empty>'+esc(g.error)+'</div>';return;}
    drawGraph(g);
    $('right').style.display='block';
  });
}
function drawGraph(g){
  var nodes=g.nodes,edges=g.edges,idx={};
  nodes.forEach(function(n,i){idx[n.id]=i;});
  var BW=260,BH=58,GY=104,X=60,T=30;
  var W=X+BW+230,H=T*2+nodes.length*GY;
  function yc(i){return T+i*GY+BH/2;}
  var rc={analyze:'#0ea5e9',modify:'#6366f1',test:'#10b981',review:'#f59e0b'};
  var s='<svg width='+W+' height='+H+' xmlns="http://www.w3.org/2000/svg">';
  s+='<defs><marker id=arr markerWidth=10 markerHeight=10 refX=8 refY=3 orient=auto><path d="M0,0 L8,3 L0,6 Z" fill="#64748b"/></marker>';
  s+='<marker id=arb markerWidth=10 markerHeight=10 refX=8 refY=3 orient=auto><path d="M0,0 L8,3 L0,6 Z" fill="#ef4444"/></marker></defs>';
  edges.forEach(function(e){
    var a=idx[e.from],b=idx[e.to];
    if(a==null||b==null)return;
    var back=e.loop||a>=b||['retry','backTo','return'].indexOf(e.kind)>=0;
    var ya=yc(a),yb=yc(b);
    if(!back){
      var x=X+BW/2;
      s+='<path d="M'+x+','+(T+a*GY+BH)+' L'+x+','+(T+b*GY)+'" stroke="#94a3b8" fill=none marker-end="url(#arr)"/>';
    }else{
      var xr=X+BW,cx=xr+110;
      s+='<path d="M'+xr+','+ya+' C'+cx+','+ya+' '+cx+','+yb+' '+xr+','+yb+'" stroke="#ef4444" stroke-dasharray="5 4" fill=none marker-end="url(#arb)"/>';
      if(e.label)s+='<text x='+(cx+6)+' y='+((ya+yb)/2)+' fill="#ef4444">'+esc(e.label)+'</text>';
    }
  });
  nodes.forEach(function(n,i){
    var y=T+i*GY,c=rc[n.role]||'#475569';
    s+='<g><rect x='+X+' y='+y+' width='+BW+' height='+BH+' rx=10 fill="#fff" stroke="'+c+'" stroke-width=2/>';
    s+='<rect x='+X+' y='+y+' width=6 height='+BH+' rx=3 fill="'+c+'"/>';
    s+='<text x='+(X+16)+' y='+(y+23)+' font-weight=600>'+esc(n.id)+'</text>';
    s+='<text x='+(X+16)+' y='+(y+42)+' fill="#64748b">'+esc(n.kind)+(n.role?' · '+esc(n.role):'')+'</text></g>';
  });
  s+='</svg>';
  $('graphpane').innerHTML=s;
}
function dryRun(){
  if(!S.cur)return;
  $('out').textContent='Running…';
  var a=$('args').value.trim();
  var args=a?a.split(/\\s+/):[];
  fetch('/api/run',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({iter:S.cur,args:args,live:$('live').checked,allowUngoverned:$('ung').checked})})
    .then(function(r){return r.json();}).then(function(d){$('out').textContent=JSON.stringify(d,null,2);})
    .catch(function(err){$('out').textContent='ERR '+err;});
}
$('list').addEventListener('click',function(ev){var el=ev.target.closest('.it');if(el)pick(el.getAttribute('data-id'));});
$('intent').addEventListener('keydown',function(ev){if(ev.key==='Enter')suggest();});
jget('/api/iters').then(function(d){S.iters=d;renderList();});
</script>`;

export async function serveIter(port: number): Promise<void> {
  registerBuiltinStrategies();
  const repoRoot = process.cwd();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(HOME); return; }
      if (req.method === 'GET' && url.pathname === '/api/iters') { json(res, 200, listIters(url.searchParams.get('dir') ?? undefined, repoRoot)); return; }
      if (req.method === 'GET' && url.pathname === '/api/suggest') { json(res, 200, suggestIters(url.searchParams.get('intent') ?? '', url.searchParams.get('dir') ?? undefined, repoRoot)); return; }
      if (req.method === 'GET' && url.pathname === '/api/graph') {
        const ref = url.searchParams.get('iter') ?? '';
        const path = ref.includes('/') ? ref : listIters(undefined, repoRoot).find((e) => e.id === ref)?.path;
        const v = path ? loadIterFile(path) : undefined;
        if (!v?.ok || !v.iter) { json(res, 404, { error: 'iter is invalid or not found' }); return; }
        json(res, 200, toGraphView(v.iter)); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/run') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (!body.iter) { json(res, 400, { error: 'missing iter' }); return; }
        const result = await runIter({
          iterRef: String(body.iter), dir: body.dir, taskArgv: Array.isArray(body.args) ? body.args.map(String) : [],
          live: !!body.live, allowUngoverned: !!body.allowUngoverned, repoRoot,
        });
        json(res, result.status === 'blocked' || result.status === 'failed' ? 422 : 200, result); return;
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  await new Promise<void>((resolve) => server.listen(port, () => resolve()));
  server.requestTimeout = 0;   // 关请求超时:DGM 单题闭环同步跑约 10 分钟,别被默认 5 分钟 408 掐断
  server.timeout = 0;
  server.headersTimeout = 0;
  console.log(`iter runtime demo server started: http://localhost:${port}`);
  console.log(`  curl http://localhost:${port}/api/iters`);
  console.log(`  curl -XPOST http://localhost:${port}/api/run -d '{"iter":"gepa","live":true,"allowUngoverned":true,"args":["--trainset","/tmp/gepa_train.jsonl","--max-metric-calls","6"]}'`);
}
