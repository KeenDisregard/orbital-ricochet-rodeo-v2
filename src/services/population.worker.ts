import {
    type PopulationWorkerRequest,
    type PopulationWorkerResponse,
    synthesizeMasterOrdem1M
} from '../physics/masterOrdemPopulation';

export type { PopulationWorkerRequest, PopulationWorkerResponse };

/**
 * Deterministic message handler for the transient 1M population synthesis worker.
 * Transfers the four large typed-array backing buffers with zero duplication.
 */
export function handlePopulationWorkerMessage(
    msg: PopulationWorkerRequest,
    postReply: (res: PopulationWorkerResponse, transfer?: Transferable[]) => void
): void {
    if (msg.type !== 'GENERATE_1M') {
        postReply({
            type: 'GENERATE_1M_ERROR',
            requestId: msg.requestId,
            message: `Unsupported population worker message type: ${String((msg as { type?: unknown }).type)}`
        });
        return;
    }

    try {
        const res = synthesizeMasterOrdem1M({
            count: msg.count,
            seed: msg.seed,
            rebaseEpochMs: msg.rebaseEpochMs
        });

        const primaryBuf = res.primaryOrbBuffer.buffer as ArrayBuffer;
        const phaseLoBuf = res.phaseLoBuffer.buffer as ArrayBuffer;
        const mCurrBuf = res.initialMCurr.buffer as ArrayBuffer;
        const anchorBuf = res.anchorPhaseF64.buffer as ArrayBuffer;

        const workerHeapEstimateBytes =
            primaryBuf.byteLength +
            phaseLoBuf.byteLength +
            mCurrBuf.byteLength +
            anchorBuf.byteLength +
            res.histAlt50km.byteLength +
            res.histInc5deg.byteLength +
            res.matrix72Cell.byteLength +
            res.refHistAlt50km.byteLength +
            res.refHistInc5deg.byteLength;

        postReply(
            {
                type: 'GENERATE_1M_RESULT',
                requestId: msg.requestId,
                count: res.count,
                rebaseEpochMs: res.rebaseEpochMs,
                primaryOrbBuffer: primaryBuf,
                phaseLoBuffer: phaseLoBuf,
                initialMCurr: mCurrBuf,
                anchorPhaseF64: anchorBuf,
                histAlt50km: res.histAlt50km,
                histInc5deg: res.histInc5deg,
                matrix72Cell: res.matrix72Cell,
                refHistAlt50km: res.refHistAlt50km,
                refHistInc5deg: res.refHistInc5deg,
                workerHeapEstimateBytes
            },
            [primaryBuf, phaseLoBuf, mCurrBuf, anchorBuf]
        );
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        postReply({
            type: 'GENERATE_1M_ERROR',
            requestId: msg.requestId,
            message
        });
    }
}

// Guard top-level worker registration for Node Vitest environment safety
if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
    self.addEventListener('message', (event: MessageEvent<PopulationWorkerRequest>) => {
        handlePopulationWorkerMessage(event.data, (res, transfer) => {
            if (transfer && transfer.length > 0) {
                (self as unknown as { postMessage: (msg: unknown, transfer: Transferable[]) => void }).postMessage(
                    res,
                    transfer
                );
            } else {
                (self as unknown as { postMessage: (msg: unknown) => void }).postMessage(res);
            }
        });
    });
}
