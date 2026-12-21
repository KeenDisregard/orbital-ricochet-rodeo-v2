/**
 * Off-main-thread Web Worker entrypoint for conjunction screening.
 *
 * Node-Vitest safe (REQ-3-20): guards top-level `self` access so importing this
 * module in `environment: 'node'` never throws ReferenceError.
 */

import {
    ConjunctionWorkerCore,
    RESULT_SLAB_BYTES_PER_ALERT,
    RESULT_SLAB_STRIDE_F64,
    type ConjunctionWorkerRequest,
    type ConjunctionWorkerResponse,
    type WorkerCatalogEntry
} from './conjunctionWorkerCore';

export {
    RESULT_SLAB_STRIDE_F64,
    RESULT_SLAB_BYTES_PER_ALERT,
    type ConjunctionWorkerRequest,
    type ConjunctionWorkerResponse,
    type WorkerCatalogEntry
};

export interface ConjunctionWorkerScope {
    addEventListener: (type: 'message', listener: (ev: MessageEvent<ConjunctionWorkerRequest>) => void) => void;
    postMessage: (message: ConjunctionWorkerResponse, transfer?: Transferable[]) => void;
}

const core = new ConjunctionWorkerCore();

export function handleConjunctionWorkerMessage(
    msg: ConjunctionWorkerRequest,
    postReply: (res: ConjunctionWorkerResponse, transfer?: Transferable[]) => void
): void {
    switch (msg.type) {
        case 'SYNC_CATALOG':
            core.handleSyncCatalog(msg.catalogRevision, msg.entries);
            return;
        case 'SET_CA_PACK':
            try {
                core.handleSetCaPack(msg.packId, msg.packVersion, msg.buffer);
            } catch (err) {
                postReply({
                    type: 'SCREEN_ERROR',
                    requestId: -1,
                    catalogRevision: -1,
                    message: err instanceof Error ? err.message : String(err)
                });
            }
            return;
        case 'EVICT_CA_PACK':
            core.handleEvictCaPack(msg.packId, msg.packVersion);
            return;
        case 'CLEAR_CA_PACKS':
            core.handleClearCaPacks(msg.packVersion);
            return;
        case 'ABORT':
            core.handleAbort(msg.upToRequestId, msg.catalogRevision);
            return;
        case 'SCREEN_PASS': {
            try {
                const res = core.handleScreenPass(msg);
                const transfers: Transferable[] = [];
                if (res.resultSlab && res.resultSlab.byteLength > 0) {
                    transfers.push(res.resultSlab);
                }
                if (res.returnedVisibilityBitset && res.returnedVisibilityBitset.byteLength > 0) {
                    transfers.push(res.returnedVisibilityBitset);
                }
                postReply(res, transfers);
            } catch (err) {
                const transfers: Transferable[] = [];
                const resSlab =
                    msg.returnSlab && msg.returnSlab.byteLength > 0 ? msg.returnSlab : undefined;
                const bitsetBuf =
                    msg.visibilityBitset?.buffer instanceof ArrayBuffer &&
                    msg.visibilityBitset.buffer.byteLength > 0
                        ? msg.visibilityBitset.buffer
                        : undefined;
                if (resSlab) transfers.push(resSlab);
                if (bitsetBuf) transfers.push(bitsetBuf);
                postReply(
                    {
                        type: 'SCREEN_ERROR',
                        requestId: msg.requestId,
                        catalogRevision: msg.catalogRevision,
                        message: err instanceof Error ? err.message : String(err),
                        resultSlab: resSlab,
                        returnedVisibilityBitset: bitsetBuf
                    },
                    transfers
                );
            }
            return;
        }
    }
}

export function attachConjunctionWorkerScope(scope: ConjunctionWorkerScope): void {
    scope.addEventListener('message', (ev: MessageEvent<ConjunctionWorkerRequest>) => {
        handleConjunctionWorkerMessage(ev.data, (res, transfer) => {
            if (transfer && transfer.length > 0) {
                scope.postMessage(res, transfer);
            } else {
                scope.postMessage(res);
            }
        });
    });
}

if (
    typeof self !== 'undefined' &&
    typeof (self as unknown as { addEventListener?: unknown }).addEventListener === 'function'
) {
    attachConjunctionWorkerScope(self as unknown as ConjunctionWorkerScope);
}
