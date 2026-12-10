import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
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
