import { useState } from 'react';
import { PlusCircle, X } from 'lucide-react';
import { simulationService } from '../../services/SimulationService';
import { useStore } from '../../store/useStore';
import type { TLE } from '../../types/aerospace';
import {
    classifyOrbitType,
    getCanonicalSatKey,
    normalizeTleForSgp4,
    safeTwoline2satrec
} from '../../utils/tleCatalog';

export interface AddTLEModalProps {
    data: TLE[];
}

export function AddTLEModal({ data }: AddTLEModalProps) {
    const [isOpen, setIsOpen] = useState(false);
    const [name, setName] = useState('');
    const [line1, setLine1] = useState('');
    const [line2, setLine2] = useState('');
    const [error, setError] = useState('');
    const addCustomSatellite = useStore((state) => state.addCustomSatellite);
    const addToast = useStore((state) => state.addToast);

    if (!isOpen) {
        return (
            <button id="add-tle-toggle" className="btn btn-block btn-primary" onClick={() => setIsOpen(true)}>
                <PlusCircle size={16} /> ADD TLE
            </button>
        );
    }

    const handleSubmit = () => {
        const trimmedName = name.trim();
        const trimmedLine1 = line1.trim();
        const trimmedLine2 = line2.trim();

        if (!trimmedName || !trimmedLine1 || !trimmedLine2) {
            setError('Name, TLE Line 1, and TLE Line 2 are required.');
            return;
        }

        try {
            const norm = normalizeTleForSgp4(trimmedLine1, trimmedLine2);

            if (norm.canonicalKey === '0' || norm.noradId === 0) {
                setError('Placeholder catalog ID (00000) is not permitted for custom TLE entries.');
                return;
            }

            const isDuplicate = data.some((s) => getCanonicalSatKey(s) === norm.canonicalKey);
            if (isDuplicate) {
                setError(`Catalog ID ${norm.canonicalKey} already exists in the loaded catalog.`);
                return;
            }

            const satrec = safeTwoline2satrec({ line1: norm.line1, line2: norm.line2 });
            const orbitType = classifyOrbitType(satrec);

            const newSat: TLE = {
                name: trimmedName,
                line1: norm.line1,
                line2: norm.line2,
                satId: norm.noradId,
                catalogNo: norm.canonicalKey,
                constellationId: 'custom',
                constellationIds: ['custom'],
                orbitType
            };

            // Validate and insert into simulation worker pool BEFORE updating store
            const insertedIndex = simulationService.addSatellite(newSat);
            if (insertedIndex < 0) {
                setError('Simulation worker shard is unavailable; cannot add satellite.');
                return;
            }
            addCustomSatellite(newSat);
            addToast(`Added satellite ${trimmedName} (#${norm.canonicalKey})`, 'success');
            setError('');
            setName('');
            setLine1('');
            setLine2('');
            setIsOpen(false);
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Invalid TLE format or checksum.';
            setError(msg);
        }
    };

    return (
        <div id="tle-modal" className={`modal-overlay ${isOpen ? 'open' : ''}`}>
            <div className="modal-content">
                <div className="modal-header">
                    <div className="panel-header">
                        <PlusCircle size={18} />
                        <span>ADD CUSTOM TLE</span>
                    </div>
                    <button className="btn btn-icon modal-close" aria-label="Close modal" onClick={() => setIsOpen(false)}>
                        <X size={18} />
                    </button>
                </div>

                <div className="modal-body">
                    <div className="form-group">
                        <label className="form-label" htmlFor="tle-name">SATELLITE NAME</label>
                        <input
                            id="tle-name"
                            className="form-input"
                            placeholder="e.g., ISS (ZARYA)"
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                        />
                    </div>

                    <div className="form-group">
                        <label className="form-label" htmlFor="tle-line1">TLE LINE 1</label>
                        <input
                            id="tle-line1"
                            className="form-input monospace"
                            placeholder="1 25544U 98067A..."
                            value={line1}
                            onChange={(e) => setLine1(e.target.value)}
                        />
                    </div>

                    <div className="form-group">
                        <label className="form-label" htmlFor="tle-line2">TLE LINE 2</label>
                        <input
                            id="tle-line2"
                            className="form-input monospace"
                            placeholder="2 25544  51.6416..."
                            value={line2}
                            onChange={(e) => setLine2(e.target.value)}
                        />
                    </div>

                    {error && (
                        <div id="tle-error" role="alert" style={{ color: '#ff5555', fontSize: '12px', marginTop: '8px' }}>
                            {error}
                        </div>
                    )}
                </div>

                <div className="modal-footer">
                    <button id="tle-cancel" className="btn" onClick={() => { setError(''); setIsOpen(false); }}>CANCEL</button>
                    <button id="tle-submit" className="btn btn-primary" onClick={handleSubmit}>ADD SATELLITE</button>
                </div>
            </div>
        </div>
    );
}
