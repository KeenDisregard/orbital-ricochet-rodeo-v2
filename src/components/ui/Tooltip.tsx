import { useEffect, useState } from 'react';
import { useStore } from '../../store/useStore';

export function Tooltip() {
    const hoveredSatId = useStore((state) => state.hoveredSatId);
    const [pos, setPos] = useState({ x: 0, y: 0 });
    const [visible, setVisible] = useState(false);

    useEffect(() => {
        if (!hoveredSatId) {
            setVisible(false);
            return;
        }

        setVisible(true);

        const handleMove = (e: MouseEvent) => {
            // Offset slightly so cursor doesn't cover text
            setPos({ x: e.clientX + 15, y: e.clientY + 15 });
        };

        window.addEventListener('mousemove', handleMove);
        return () => window.removeEventListener('mousemove', handleMove);
    }, [hoveredSatId]);

    if (!visible || !hoveredSatId) return null;

    return (
        <div style={{
            position: 'fixed',
            left: pos.x,
            top: pos.y,
            background: 'rgba(0, 20, 40, 0.9)',
            border: '1px solid var(--accent-cyan)',
            color: 'var(--text-primary)',
            padding: '4px 8px',
            borderRadius: '4px',
            fontSize: '12px',
            fontFamily: 'monospace',
            pointerEvents: 'none',
            zIndex: 1000,
            whiteSpace: 'nowrap',
            boxShadow: '0 0 10px rgba(0, 0, 0, 0.5)'
        }}>
            {hoveredSatId}
        </div>
    );
}
