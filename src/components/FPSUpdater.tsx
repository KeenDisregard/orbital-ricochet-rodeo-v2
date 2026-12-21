import { useFrame } from '@react-three/fiber';
import { useRef } from 'react';

export function FPSUpdater() {
    const frameCount = useRef(0);
    const lastTime = useRef(performance.now());

    useFrame(() => {
        frameCount.current++;
        const time = performance.now();

        if (time >= lastTime.current + 1000) {
            const fps = Math.round((frameCount.current * 1000) / (time - lastTime.current));

            // Direct DOM manipulation for zero-react-render-cycle overhead
            const el = document.getElementById('fps-display');
            if (el) {
                el.innerText = `${fps} FPS`;
                // Color coding
                if (fps < 30) el.style.color = '#ff3333';
                else if (fps < 55) el.style.color = '#ffff33';
                else el.style.color = '#00ffff';
            }

            frameCount.current = 0;
            lastTime.current = time;
        }
    });

    return null;
}
