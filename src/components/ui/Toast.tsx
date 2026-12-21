import { useEffect } from 'react';
import { useStore, type ToastMessage } from '../../store/useStore';
import { X, CheckCircle, AlertTriangle, Info, AlertOctagon } from 'lucide-react';

function ToastItem({ toast }: { toast: ToastMessage }) {
    const removeToast = useStore((state) => state.removeToast);

    useEffect(() => {
        const timer = setTimeout(() => {
            removeToast(toast.id);
        }, toast.duration || 3000);
        return () => clearTimeout(timer);
    }, [toast, removeToast]);

    const getIcon = () => {
        switch (toast.type) {
            case 'success': return <CheckCircle size={18} />;
            case 'warning': return <AlertTriangle size={18} />;
            case 'error': return <AlertOctagon size={18} />;
            default: return <Info size={18} />;
        }
    };

    const getColor = () => {
        switch (toast.type) {
            case 'success': return 'var(--accent-green, #0f0)';
            case 'warning': return 'var(--accent-orange, #fa0)';
            case 'error': return 'var(--accent-red, #f55)';
            default: return 'var(--accent-cyan, #0ff)';
        }
    };

    return (
        <div style={{
            background: 'rgba(5, 10, 20, 0.9)',
            border: `1px solid ${getColor()}`,
            color: '#fff',
            padding: '12px 16px',
            borderRadius: '4px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
            marginBottom: '8px',
            minWidth: '300px',
            pointerEvents: 'auto',
            animation: 'fadeIn 0.3s ease-out'
        }}>
            <span style={{ color: getColor() }}>{getIcon()}</span>
            <span style={{ flex: 1, fontFamily: 'monospace', fontSize: '13px' }}>{toast.message}</span>
            <button
                onClick={() => removeToast(toast.id)}
                style={{ background: 'none', border: 'none', color: '#666', cursor: 'pointer', padding: 0 }}
            >
                <X size={14} />
            </button>
        </div>
    );
}

export function ToastContainer() {
    const toasts = useStore((state) => state.toasts);

    return (
        <div style={{
            position: 'fixed',
            bottom: '20px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 2000,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            pointerEvents: 'none'
        }}>
            {toasts.map((toast) => (
                <ToastItem key={toast.id} toast={toast} />
            ))}
        </div>
    );
}
