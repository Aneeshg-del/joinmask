import { runMaskingPipeline } from '../engine/pipeline';
import type { WorkerRequest, WorkerResponse } from '../types';

const ctx: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

const STAGE_PERCENT: Record<string, number> = {
  parse: 15,
  mask: 45,
  serialize: 68,
  verify: 85,
};

ctx.addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (!msg || msg.type !== 'run') return;

  const { runId } = msg;

  try {
    const result = await runMaskingPipeline(msg.files, msg.config, {
      onProgress: (stage, detail) => {
        const progress: WorkerResponse = {
          type: 'progress',
          runId,
          stage,
          detail,
          percent: STAGE_PERCENT[stage] ?? 50,
        };
        ctx.postMessage(progress);
      },
    });

    const transferables: Transferable[] = [];
    const strictExportAllowed =
      result.report.exportAllowed &&
      result.report.integrity.status === 'PASS' &&
      result.report.residuals.confirmed.total === 0 &&
      !result.report.maskingReview.requiresAcknowledgment &&
      !result.report.maskingReview.staleAcknowledgmentRejected &&
      result.report.maskingReview.status !== 'BLOCKED';

    // Fail-closed at the worker boundary: never transfer output CSV buffers unless every gate passes.
    const outputs = strictExportAllowed
      ? result.outputs.map((out) => {
          const encoded = new TextEncoder().encode(out.csvText);
          const buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
          transferables.push(buffer);
          return {
            name: out.name,
            fileName: out.fileName,
            buffer,
            byteLength: out.byteLength,
            rowCount: out.rowCount,
          };
        })
      : [];

    const response: WorkerResponse = {
      type: 'result',
      runId,
      outputs,
      report: result.report,
      approvalBinding: result.approvalBinding,
    };
    ctx.postMessage(response, transferables);
  } catch (err) {
    const errorResponse: WorkerResponse = {
      type: 'error',
      runId,
      errorName: err instanceof Error ? err.name : 'UnknownError',
      message: err instanceof Error ? err.message : String(err),
    };
    ctx.postMessage(errorResponse);
  }
});
