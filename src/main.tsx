import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.tsx';
import './index.css';

/**
 * Mount the Orbital Ricochet Rodeo application root cleanly.
 */
export function mountApp(container: HTMLElement | null = typeof document !== 'undefined' ? document.getElementById('root') : null): ReactDOM.Root | null {
    if (!container) {
        return null;
    }
    const root = ReactDOM.createRoot(container);
    root.render(
        <React.StrictMode>
            <App />
        </React.StrictMode>
    );
    return root;
}

if (typeof document !== 'undefined') {
    mountApp();
}
