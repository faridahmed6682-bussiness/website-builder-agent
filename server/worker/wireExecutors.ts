// RAM two-service split — merge wiring (P05). The ONLY place the
// S05 route hooks meet the S06/S07 executors. Called once from the
// worker boot (workerBoot.startWorker) before listen; never in
// api/all role (routes 404 there, and registering would keep the
// executor graphs referenced for no reason).

import {
  registerMcpCloseHandler,
  registerMcpHandler,
  registerVerifyHandler,
  type McpCloseHandler,
  type McpHandler,
  type VerifyHandler,
} from './internalRoutes.ts';
import {
  executeVerifyJob,
  VerifyAbortedError,
  VerifyBusyError,
  VerifyValidationError,
} from './verifyExecutor.ts';
import { beginMcpVerifyExclusion, clearVerifyRamMode, endMcpVerifyExclusion, handleMcpClose, mcpRpcHandler, setVerifyRunningForRamBudget } from './mcpExecutor.ts';

/** Error carrying an HTTP status + machine code internalRoutes
 * honours (duck-typed there so internalRoutes never imports the
 * executors). */
function httpError(
  status: number,
  message: string,
  errorCode?: string,
): Error & { status: number; errorCode?: string } {
  return Object.assign(new Error(message), {
    status,
    ...(errorCode ? { errorCode } : {}),
  });
}

export interface WireExecutorsDeps {
  /** Test hooks; production uses the real executors. */
  executeVerifyJob?: typeof executeVerifyJob;
  mcpHandler?: McpHandler;
  mcpCloseHandler?: McpCloseHandler;
}

/** Wire verify + MCP + MCP-close executors into the internal
 * routes. Returns an unwire function (tests; production never
 * calls it — unwired routes answer the 501 tripwire). */
export function wireWorkerExecutors(deps: WireExecutorsDeps = {}): () => void {
  const runVerify = deps.executeVerifyJob ?? executeVerifyJob;
  const verifyHandler: VerifyHandler = async (body, signal) => {
    // A06-H2/A14-M3: evict idle MCP children + cap MCP to 1 while
    // verify runs (joint RAM budget on the 512MB worker).
    setVerifyRunningForRamBudget(true);
    // Pass4 C1: purge every MCP runtime and refuse new MCP spawns
    // for the job's duration. The verify sandbox masks environs of
    // pids alive at spawn (supervisor/worker), but an MCP child
    // spawned mid-job would be unmasked — mutual exclusion is the
    // only closure for MCP credentials, and it also subsumes the
    // idle-eviction RAM measure above.
    await beginMcpVerifyExclusion().catch(() => undefined);
    try {
      return await runVerify(body, { signal });
    } catch (err) {
      // Error mapping (P05 §3 + S06 header): validation -> 400
      // (provably not executed, API falls back local), queue full
      // -> 503 {errorCode:'BUSY'} (distinct from a wake-class 503,
      // so the client falls back instead of retrying), client
      // disconnect -> 499, anything else rethrows -> scrubbed 500.
      if (err instanceof VerifyValidationError) {
        throw httpError(400, err.message, 'VERIFY_VALIDATION');
      }
      if (err instanceof VerifyBusyError) throw httpError(503, err.message, 'BUSY');
      if (err instanceof VerifyAbortedError) throw httpError(499, err.message, 'ABORTED');
      throw err;
    } finally {
      endMcpVerifyExclusion();
      clearVerifyRamMode();
    }
  };
  registerVerifyHandler(verifyHandler);
  // mcpRpcHandler never throws: validation refusals return
  // {ok:false} in a 200 envelope, tool failures
  // {ok:true,result:{ok:false}} — remoteTransport's
  // not-executed vs unknown-outcome contract (P05 §3).
  registerMcpHandler(deps.mcpHandler ?? mcpRpcHandler);
  // Purge RPC (P12 §3): handleMcpClose answers {status, body};
  // flatten to the route contract (200 body / thrown {status}).
  registerMcpCloseHandler(deps.mcpCloseHandler ?? (async (body) => {
    const out = await handleMcpClose(body);
    if (out.status >= 400) {
      const message = !out.body.ok ? out.body.error : 'mcp close refused';
      throw httpError(out.status, message);
    }
    return out.body;
  }));
  return () => {
    registerVerifyHandler(null);
    registerMcpHandler(null);
    registerMcpCloseHandler(null);
  };
}
