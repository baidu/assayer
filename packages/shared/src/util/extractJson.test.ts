import { describe, it, expect } from 'vitest';
import { extractJson } from './extractJson.js';

describe('extractJson', () => {
  it('从 ```json 围栏里取', () => {
    expect(extractJson('前言\n```json\n{"a":1}\n```\n后记')).toEqual({ a: 1 });
  });
  it('无围栏的裸 JSON 也认', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
  });
  it('容忍尾随逗号 —— 模型很常见地多写一个,严格解析会白烧一次重试(实测 ① 首次尝试就这样废掉)', () => {
    expect(extractJson('{"a":1,"b":{"c":2,},}')).toEqual({ a: 1, b: { c: 2 } });
    expect(extractJson('```json\n{"list":[1,2,],}\n```')).toEqual({ list: [1, 2] });
  });
  it('真正的坏 JSON 仍返回 null(不放宽其它语法)', () => {
    expect(extractJson('{a:1}')).toBeNull();
    expect(extractJson('我先问一下要做什么')).toBeNull();
    expect(extractJson('')).toBeNull();
  });
  it('字符串里的逗号加括号不会被误删', () => {
    expect(extractJson('{"s":"a,]b"}')).toEqual({ s: 'a,]b' });
  });
  it('正文首尾有多余字符时,截出其中第一个闭合 JSON 块(实测 E 探针:完整对象后尾随 `"}` 整体解析失败)', () => {
    expect(extractJson('{"probe":{"side":"base","script":"exit 0\\n"}}"}')).toEqual({ probe: { side: 'base', script: 'exit 0\n' } });
    expect(extractJson('好的,我先在 base 侧试跑:{"probe":{"side":"base","cmd":"jq -n 1"}} 跑完告诉我')).toEqual({ probe: { side: 'base', cmd: 'jq -n 1' } });
  });
  it('括号配对扫描跳过字符串字面量里的括号,不被提前截断', () => {
    expect(extractJson('{"s":"} not the end {","n":1} trailing')).toEqual({ s: '} not the end {', n: 1 });
    expect(extractJson('{"s":"escaped \\" quote }","n":2}!!')).toEqual({ s: 'escaped " quote }', n: 2 });
  });
  it('expectKeys 挡住括号兜底的误命中 —— 底座原始事件流会被截出首行事件对象当成结论', () => {
    const stream = '{"type":"thread.started","thread_id":"01a1"}\n{"type":"turn.started"}\n'
      + '{"type":"item.completed","item":{"id":"i0","type":"error","message":"..."}}';
    // 不给 expectKeys:截出第一行事件,keys 非空 → 上层会当成"复核拿到结论"(这就是回归)
    expect(extractJson(stream)).toEqual({ type: 'thread.started', thread_id: '01a1' });
    // 给了期望字段:一个都没命中 → 丢弃,老实返回 null
    expect(extractJson(stream, ['pass', 'findings'])).toBeNull();
  });
  it('expectKeys 命中其一即接受;且不影响严格解析那两级', () => {
    expect(extractJson('说明在前 {"pass":true,"why":"ok"} 说明在后', ['pass'])).toEqual({ pass: true, why: 'ok' });
    expect(extractJson('{"findings":"x"}', ['pass', 'findings'])).toEqual({ findings: 'x' });
    // 整段就是纯 JSON 时走第一级,expectKeys 不参与(调用方拿到什么由 schema 校验兜)
    expect(extractJson('{"other":1}', ['pass'])).toEqual({ other: 1 });
  });
  it('给了 expectKeys 时跳过叙述里的括号继续找(实测讨论 agent 开场白写了 `f(0;…;{N-1})`,结论 JSON 被整段丢掉)', () => {
    const body = '证据:`f(0;…;{N-1})` 与 `[$x0,…]` 会撞长度上限;另见 {"note":1}。\n\n{"plan":{"inputShape":"def f(...)"},"rationale":"r"}';
    expect(extractJson(body, ['plan'])).toEqual({ plan: { inputShape: 'def f(...)' }, rationale: 'r' });
    // 不给 expectKeys 保持原语义:第一个闭合块不是 JSON 即返回 null
    expect(extractJson('看 {N-1} 这里 {"a":1}')).toBeNull();
  });
  it('第一个代码块是脚本而非结论 → 给了 expectKeys 时回到整段正文找', () => {
    const body = '先跑了:\n```sh\nfor i in $(seq 1 3); do echo {}; done\n```\n结论:{"plan":{"a":1}}';
    expect(extractJson(body, ['plan'])).toEqual({ plan: { a: 1 } });
  });
  it('JSON 字符串里含 ``` 时不被围栏正则截断(H-15:需求讲代码块,① 的回复里引用了 ```js 写法)', () => {
    const obj = { rootCause: { description: '渲染含 <!-- --> 的 ``` 代码块时注释被替换' }, steps: ['写 ```js line_number:false 再看输出'] };
    const body = '分析如下:\n```json\n' + JSON.stringify(obj, null, 2) + '\n```\n以上。';
    expect(extractJson(body)).toEqual(obj);
    expect(extractJson(body, ['rootCause'])).toEqual(obj);
    // 字符串里是 ```json 也一样
    const obj2 = { intent: { kind: 'feature' }, note: '用户会写 ```json 代码块' };
    expect(extractJson('```json\n' + JSON.stringify(obj2) + '\n```')).toEqual(obj2);
  });
  it('围栏里的 JSON 本身是坏的,修复后仍返回 null(不因新增的扫描放宽语法)', () => {
    expect(extractJson('```json\n{a:1, "s":"```"}\n```')).toBeNull();
  });
});
