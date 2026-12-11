import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
// 两种字体随构建产物发布,不从网络加载;只带 400 / 500 两档西文字形,中文走系统字体回退
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './styles/tokens.css';
import './styles/app.css';
import './styles/workspace.css';
import './styles/panel.css';
import './styles/decide.css';
import './styles/iter.css';

// 根路径就是新版 SPA;开发时也是 http://localhost:5173/。
ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <BrowserRouter>
            <App />
        </BrowserRouter>
    </React.StrictMode>,
);
