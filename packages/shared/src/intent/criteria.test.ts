import { describe, it, expect } from 'vitest';
import { parseCriteria, criteriaShapeProblems, criterionSatisfied, literalLeaked, printArgs, basisFragments, normQuote } from './criteria.js';

describe('intent/criteria', () => {
  it('parseCriteria: drops entries without cmd, kind defaults to new, expectations are normalised', () => {
    const cs = parseCriteria([{ id: 'k1', cmd: ' node -e x ', expect: { exitCode: '0', stdoutContains: ['a', ''] } }, { id: 'k2' }, { kind: 'keep', cmd: 'y' }]);
    expect(cs.map((c) => [c.id, c.kind, c.cmd])).toEqual([['k1', 'new', 'node -e x'], ['k3', 'keep', 'y']]);
    expect(cs[0]!.expect).toEqual({ exitCode: 0, stdoutContains: ['a'], stdoutNotContains: [] });
  });
  it('literalLeaked: a long literal counts on appearance; a short one only when quoted', () => {
    expect(literalLeaked(`node -e "console.log('ok')"`, 'ok')).toBe(true);
    expect(literalLeaked('node -e "console.log(h.etag ?? null)"', 'null')).toBe(false);
    expect(literalLeaked(`printf '%s' '</1>; rel="p"'`, '</1>; rel="p"')).toBe(true);
    expect(literalLeaked('node -e "f()"', 'zzz')).toBe(false);
  });
  it('literalLeaked: a literal appearing only as input to the code under test → not self-reported', () => {
    const cases: Array<[string, string]> = [
      ["node -e \"const e=require('./lib/express.js');const a=e();try{a.resolve('unknown')}catch(err){console.log(err.message)}\"", "unknown"],
      ["node -e \"const e=require('./lib/express.js');const a=e();a.register('B',()=>({name:'b'}));a.register('A',(c)=>({b:c.resolve('B')}));console.log(a.resolve('A').b.name);\"", "b"],
      ["node -e \"const e=require('./lib/express.js');const h=require('node:http');const p=e(),c=e();p.register('svc',()=>({v:'parent'}));c.register('svc',()=>({v:'child'}));p.use(c);p.get('/',(q,s)=>s.end(q.resolve('svc').v));c.get('/',(q,s)=>s.end(q.resolve('svc').v));const svr=p.listen(0,()=>{h.get('http://127.0.0.1:'+svr.address().port,res=>{let d='';res.on('data',x=>d+=x);res.on('end',()=>{console.log(d);svr.close()})})});\"", "child"],
      ["node -e \"const express=require('./'); const app=express(); app.register('appService',()=>({value:'app'})); app.get('/',(req,res)=>res.json(req.resolve('appService'))); const server=app.listen(0,async()=>{const port=server.address().port; console.log(await (await fetch('http://127.0.0.1:'+port)).text()); server.close(()=>process.exit(0));});\"", "app"],
      ["node -e \"const E=require('./lib/express'); const parent=E(); const child=E(); const n=Buffer.from('76657273696f6e','hex').toString(); const t=Buffer.from('746167','hex').toString(); parent.register(n,()=>t); child.register(n,()=>Buffer.from('6368696c64','hex').toString()); parent.use(child); child.emit('mount',parent); const q=Buffer.from('637573746f6d','hex').toString(); parent.register(q,()=>Buffer.from('706172656e74','hex').toString()); const r=Object.setPrototypeOf(Object.create({headers:{},method:'GET',url:'/'}, {app:{value:child}}),child.request); r.container={values:Object.create(null),app:child}; r.resolve=name=>child.resolve(name,r); console.log(JSON.stringify([r.resolve(n),r.resolve(q)]))\"", "parent"],
    ];
    for (const [cmd, lit] of cases) expect(literalLeaked(cmd, lit), `${lit} @ ${cmd.slice(0, 60)}`).toBe(false);
  });
  it('literalLeaked: a literal in a print statement still counts as self-reported', () => {
    expect(literalLeaked(`node -e "const x=f();console.log(x===1?'same':'diff')"`, 'same')).toBe(true);
    expect(literalLeaked('echo ok', 'ok')).toBe(false);   // 短字面量没被引号括起:沿用原口径
    expect(literalLeaked(`echo 'ok'; f`, 'ok')).toBe(true);
    expect(literalLeaked('sh -c "f && echo finished"', 'finished')).toBe(true);
    expect(literalLeaked(`python -c "print('hello world')"`, 'hello world')).toBe(true);
    expect(literalLeaked(`node -e "process.stdout.write('done!!')"`, 'done!!')).toBe(true);
  });
  it('literalLeaked: more self-reporting forms (node -p / stderr / sys.stdout / heredoc / jq -n / wrapper function)', () => {
    expect(literalLeaked(`node -p "require('./').f()===1?'same':'diff'"`, 'same')).toBe(true);
    expect(literalLeaked(`node -p "'finished'"`, 'finished')).toBe(true);
    expect(literalLeaked(`python3 -c "import sys; sys.stdout.write('finished')"`, 'finished')).toBe(true);
    expect(literalLeaked(`node -e "process.stderr.write('finished')"`, 'finished')).toBe(true);
    expect(literalLeaked(`node -e "console.debug('finished')"`, 'finished')).toBe(true);
    expect(literalLeaked(`jq -n '"finished"'`, 'finished')).toBe(true);
    expect(literalLeaked("cat <<'EOF'\nfinished\nEOF", 'finished')).toBe(true);
    expect(literalLeaked(`node -e "console.log(String('ok'))"`, 'ok')).toBe(true);
  });
  it('literalLeaked: nested call arguments in a print statement, command substitution and print words inside quotes are not self-reported', () => {
    expect(literalLeaked(`node -e "const a=require('./')();console.log(a.resolve('child'))"`, 'child')).toBe(false);
    expect(literalLeaked(`node -e "try{console.log(a.resolve('unknown'))}catch(e){console.log(e.message)}"`, 'unknown')).toBe(false);
    expect(literalLeaked(`node -e "console.log(JSON.stringify(x.parse('hello world')))"`, 'hello world')).toBe(false);
    expect(literalLeaked(`echo "$(node -e "require('./').run('child')")"`, 'child')).toBe(false);
    expect(literalLeaked(`node -e "a.register('echo',()=>'child');a.run()"`, 'child')).toBe(false);
  });
  it('printArgs: bracket matching skips brackets inside quotes; shell-style stops at a separator outside quotes', () => {
    expect(printArgs(`node -e "console.log(f(')'), 1)"`)).toEqual([`f(')'), 1`]);
    expect(printArgs(`printf '%s' 'a;b'; echo x | cat`)).toEqual([`'%s' 'a;b'`, 'x ']);
    expect(printArgs('node -e "myconsole.log(1); printer(2)"')).toEqual([]);
  });
  it('criteriaShapeProblems: empty expect / self-reported expect / missing basis / no new, each reported separately', () => {
    const ok = { id: 'k1', desc: '', kind: 'new' as const, cmd: 'node -e "f()"', expect: { stdoutContains: ['</1>'] }, basis: 'every URL in the array' };
    expect(criteriaShapeProblems([ok])).toEqual([]);
    const p = criteriaShapeProblems([{ ...ok, kind: 'keep', expect: {}, basis: 'x' }]);
    expect(p.join('\n')).toMatch(/expect is empty[\s\S]*missing basis[\s\S]*kind=new/);
    expect(criteriaShapeProblems([{ ...ok, kind: 'keep' }], { requireNew: false })).toEqual([]);
  });
  it('criteriaShapeProblems: duplicate ids are reported', () => {
    const c = { id: 'k1', desc: '', kind: 'new' as const, cmd: 'node -e "f()"', expect: { stdoutContains: ['</1>'] }, basis: 'every URL in the array' };
    expect(criteriaShapeProblems([c, { ...c, kind: 'keep' }]).join()).toContain('duplicate acceptance criterion id(s): k1');
  });
  it('criterionSatisfied: exit code defaults to 0 + must-contain / must-not-contain', () => {
    const c = { id: 'k1', desc: '', kind: 'new' as const, cmd: 'x', expect: { stdoutContains: ['a'], stdoutNotContains: ['b'] }, basis: 'xxxx' };
    expect(criterionSatisfied(c, { exitCode: 0, output: 'a' })).toBe(true);
    expect(criterionSatisfied(c, { exitCode: 1, output: 'a' })).toBe(false);
    expect(criterionSatisfied(c, { exitCode: 124, output: 'a' })).toBe(false);   // 超时 / 被中止:判不满足,不当判不出跳过
    expect(criterionSatisfied(c, { exitCode: 0, output: 'ab' })).toBe(false);
  });
  it('basisFragments / normQuote: quotes are checked segment by segment, each side of an ellipsis is its own segment', () => {
    expect(normQuote('a `b`\n c\uff0c')).toBe('abc');
    expect(basisFragments('需求原文:\u201c应用里关掉之后\u2026\u2026文件响应还是带 ETag\u201d')).toEqual(['应用里关掉之后', '文件响应还是带ETag']);
  });
});
