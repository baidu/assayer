import { Navigate, Route, Routes } from 'react-router-dom';
import { Workspace } from './pages/Workspace';

// 单页工作台:左栏项目/issue,中间 loop 进度 + 决策工位对话,右栏产物与运行状态。
export function App(): JSX.Element {
    return (
        <Routes>
            <Route path="/" element={<Workspace view="home" />} />
            <Route path="/new" element={<Workspace view="new-project" />} />
            <Route path="/p/:pid/settings" element={<Workspace view="settings" />} />
            <Route path="/p/:pid/new" element={<Workspace view="new-issue" />} />
            <Route path="/p/:pid/i/:iid" element={<Workspace view="issue" />} />
            <Route path="/p/:pid/i/:iid/s/:sid" element={<Workspace view="issue" />} />
            <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
    );
}
