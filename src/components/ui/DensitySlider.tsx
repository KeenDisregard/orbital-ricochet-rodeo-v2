import { useState, useCallback } from 'react';
// import { useStore } from '../../store/useStore';

export interface DensitySliderProps {
    onChange: (count: number) => void;
    max?: number;
}

export function DensitySlider({ onChange, max = 100000 }: DensitySliderProps) {
    const [localValue, setLocalValue] = useState(0); // Internal state for snappy UI

    // Debounce the call to parent to avoid generating 1000s of sats on every pixel drag
    const debouncedChange = useCallback(debounce((val: number) => {
        onChange(val);
    }, 500), [onChange]);

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const val = parseInt(e.target.value, 10);
        setLocalValue(val);
        debouncedChange(val);
    };

    return (
        <section className="control-section">
            <div className="section-label">SYNTHETIC DENSITY</div>
            <div className="slider-row" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <input
                    type="range"
                    min="0"
                    max={max}
                    step={max > 1000 ? 500 : 10}
                    value={localValue}
                    onChange={handleChange}
                    title="Performance may degrade above 10,000 satellites depending on hardware"
                    style={{ flex: 1 }}
                />
                <span className="monospace" style={{ minWidth: '50px', textAlign: 'right' }}>
                    {localValue.toLocaleString()}
                </span>
            </div>
        </section>
    );
}

// Simple debounce util inline if not exists
function debounce<T extends (...args: any[]) => void>(func: T, wait: number) {
    let timeout: ReturnType<typeof setTimeout>;
    return (...args: Parameters<T>) => {
        clearTimeout(timeout);
        timeout = setTimeout(() => func(...args), wait);
    };
}
