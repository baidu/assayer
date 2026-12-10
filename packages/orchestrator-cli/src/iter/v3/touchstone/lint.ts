// 去实例化 lint:改动文本里不得出现训练题的具体标识(题号、仓库-编号、失败测试名、issue 编号)。
// 词表由宿主从 train 题元数据生成,不对 Resumer 可见;只扫本代改动的文本。
export interface TrainMeta { instance_id: string; FAIL_TO_PASS?: string[] | string; patch?: string }

export function lintWords(meta: readonly TrainMeta[]): string[] {
  const w = new Set<string>();
  for (const m of meta) {
    w.add(m.instance_id);
    const mm = m.instance_id.match(/__(.+)-(\d+)$/);
    if (mm) { w.add(`${mm[1]}-${mm[2]}`); w.add(mm[2]!); }
    const f2p = Array.isArray(m.FAIL_TO_PASS) ? m.FAIL_TO_PASS : (() => { try { return JSON.parse(String(m.FAIL_TO_PASS ?? '[]')) as string[]; } catch { return []; } })();
    for (const t of f2p) {
      const name = t.split('::').pop()!.replace(/\[.*$/, '').replace(/ \(.*$/, '').trim().split('.').pop()!;
      if (name.length >= 8 && name.includes('_')) w.add(name);
    }
  }
  return [...w];
}

/** 命中的词(题号类按整词边界匹配,避免误伤普通数字)。 */
export function lintText(text: string, words: readonly string[]): string[] {
  const hits: string[] = [];
  for (const w of words) {
    const re = /^\d+$/.test(w) ? new RegExp(`(^|[^\\d])${w}([^\\d]|$)`) : new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (re.test(text)) hits.push(w);
  }
  return hits;
}

/** 训练题的 gold 信息:数据集里的 gold 补丁 + gold 判分逐用例(goldDir/<题>.json,partial_progress.py 的 pp_gold)。 */
export function goldOf(rows: readonly TrainMeta[], goldDir?: string): Record<string, { patch?: string; testsJson?: string }> {
  return Object.fromEntries(rows.map((r) => [r.instance_id, { ...(r.patch ? { patch: r.patch } : {}), ...(goldDir ? { testsJson: `${goldDir}/${r.instance_id}.json` } : {}) }]));
}
