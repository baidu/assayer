// 线性图标(1.5px 描边,currentColor),风格对齐 SF Symbols:圆角端点、少即是多。
import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: P): JSX.Element {
    return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
            {children}
        </svg>
    );
}

export const IconPlus = (p: P): JSX.Element => <Svg {...p}><path d="M8 3.5v9M3.5 8h9" /></Svg>;

/** 回形针:添加附件(24 画布,和上面 16 画布的图标同一套描边风格) */
export const IconPaperclip = ({ size = 16, ...rest }: P): JSX.Element => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
        <path d="M21.4 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48" />
    </svg>
);

export const IconChevron = (p: P): JSX.Element => <Svg {...p}><path d="M6 4l4 4-4 4" /></Svg>;

export const IconArrowDown = (p: P): JSX.Element => <Svg {...p}><path d="M8 3v9.5M4 8.5l4 4 4-4" /></Svg>;

export const IconArrowUp = (p: P): JSX.Element => <Svg {...p}><path d="M8 13V3.5M4 7.5l4-4 4 4" /></Svg>;

export const IconStop = (p: P): JSX.Element => <Svg {...p}><rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor" stroke="none" /></Svg>;

export const IconClose = (p: P): JSX.Element => <Svg {...p}><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></Svg>;

export const IconSettings = (p: P): JSX.Element => (
    <Svg {...p}>
        <path d="M3 5h5.5M11.5 5H13M3 11h1.5M7.5 11H13" />
        <circle cx="10" cy="5" r="1.5" />
        <circle cx="6" cy="11" r="1.5" />
    </Svg>
);

export const IconCheck = ({ draw, ...p }: P & { draw?: boolean }): JSX.Element => (
    <Svg {...p} className={`steer-check${draw ? ' draw' : ''}`}><path pathLength={1} d="M3.5 8.25l3 3 6-6.5" /></Svg>
);

/** 右侧边栏开合:圆角窗框 + 右侧分栏;open 时分栏填充 */
export function IconSidebarRight({ open, ...p }: P & { open: boolean }): JSX.Element {
    return (
        <Svg {...p}>
            <rect x="2" y="3" width="12" height="10" rx="2.25" />
            <path d="M10 3v10" />
            <rect x="10" y="3" width="4" height="10" rx="0" fill="currentColor" stroke="none" className="sb-fill" style={{ opacity: open ? 0.35 : 0 }} />
        </Svg>
    );
}

export const IconSun = (p: P): JSX.Element => (
    <Svg {...p}>
        <circle cx="8" cy="8" r="2.75" />
        <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" />
    </Svg>
);

export const IconMoon = (p: P): JSX.Element => <Svg {...p}><path d="M13 9.6A5.25 5.25 0 016.4 3a5.25 5.25 0 106.6 6.6z" /></Svg>;

export const IconDownload = (p: P): JSX.Element => <Svg {...p}><path d="M8 2.75v7.5M4.75 7.25L8 10.5l3.25-3.25M3 13.25h10" /></Svg>;

export const IconBack = (p: P): JSX.Element => <Svg {...p}><path d="M10 4L6 8l4 4" /></Svg>;

/** 能读图:圆角相框 + 山 + 太阳(模型选择器里标在能读图的模型后面) */
export const IconImage = (p: P): JSX.Element => <Svg {...p}><rect x="2.5" y="3" width="11" height="10" rx="2" /><path d="M2.75 11l3.25-3.25 2.5 2.5 1.75-1.75 3 3" /><circle cx="10.5" cy="6" r="1" /></Svg>;

export const IconEdit = (p: P): JSX.Element => <Svg {...p}><path d="M10.5 3.5l2 2L6 12H4v-2l6.5-6.5z" /></Svg>;

export const IconSearch = (p: P): JSX.Element => <Svg {...p}><circle cx="7" cy="7" r="4" /><path d="M10 10l3 3" /></Svg>;

/** 左侧边栏开合:圆角窗框 + 左侧分栏 */
export const IconSidebarLeft = (p: P): JSX.Element => <Svg {...p}><rect x="2" y="3" width="12" height="10" rx="2.25" /><path d="M6 3v10" /></Svg>;

/** 跟随系统:半明半暗的圆 */
export const IconAuto = (p: P): JSX.Element => <Svg {...p}><circle cx="8" cy="8" r="5" /><path d="M8 3a5 5 0 0 1 0 10z" fill="currentColor" stroke="none" /></Svg>;
