import { useEffect, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { useStore } from '../store/useStore';
import { simulationService } from '../services/SimulationService';

export function AnimationLoop() {
    const advanceTime = useStore((state) => state.advanceTime);
    const prevPlayingRef = useRef<boolean | null>(null);
    const prevSpeedRef = useRef<number | null>(null);
    const lastSyncedTimeRef = useRef<number>(useStore.getState().simulationTime);

    useEffect(() => {
        if (typeof document === 'undefined') return;

        const handleVisibilityChange = () => {
            if (document.visibilityState === 'visible') {
                const currentTime = useStore.getState().simulationTime;
                simulationService.setTime(currentTime);
                lastSyncedTimeRef.current = currentTime;
            }
        };

        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    useFrame((_, delta) => {
        const clampedDeltaMs = Math.min(Math.max(delta, 0) * 1000, 100);

        if (useStore.getState().isPlaying) {
            advanceTime(clampedDeltaMs);
        }

        const state = useStore.getState();

        if (prevPlayingRef.current !== state.isPlaying) {
            prevPlayingRef.current = state.isPlaying;
            simulationService.setPaused(!state.isPlaying);
            if (state.simulationTime !== lastSyncedTimeRef.current) {
                simulationService.setTime(state.simulationTime);
            }
        }

        if (prevSpeedRef.current !== state.timeSpeed) {
            prevSpeedRef.current = state.timeSpeed;
            simulationService.setMultiplier(state.timeSpeed);
        }

        // Cheap non-broadcasting authoritative clock update every frame
        simulationService.updateAuthoritativeTime(state.simulationTime);

        // Broadcast setTime only on discrete paused epoch scrubs
        if (!state.isPlaying && state.simulationTime !== lastSyncedTimeRef.current) {
            simulationService.setTime(state.simulationTime);
        }

        lastSyncedTimeRef.current = state.simulationTime;
    });

    return null;
}
