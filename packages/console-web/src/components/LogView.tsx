// 日志终端:贴底跟随,用户往上翻过就不强制贴底。
import { tr } from '../i18n';
import { useEffect, useRef } from 'react';

export function LogView({ text, maxHeight = 360 }: { text: string; maxHeight?: number }): JSX.Element {
    const ref = useRef<HTMLDivElement>(null);
    const pinned = useRef(true);

    const onScroll = (): void => {
        const el = ref.current;
        if (!el) return;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    };

    useEffect(() => {
        const el = ref.current;
        if (el && pinned.current) el.scrollTop = el.scrollHeight;
    }, [text]);

    return (
        <div className="log" ref={ref} onScroll={onScroll} style={{ maxHeight }}>
            {text || tr('(No logs yet)')}
        </div>
    );
}
