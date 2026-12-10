/** 按行着色:+ 新增 / - 删除 / @@ 位置 / 文件头 */
export function DiffView({ text }: { text: string }): JSX.Element {
    const kind = (l: string): string => (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ') ? 'meta'
        : l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '');
    return (
        <pre className="diff-view">
            {text.replace(/\n$/, '').split('\n').map((l, i) => <span key={i} className={kind(l)}>{l || ' '}</span>)}
        </pre>
    );
}
