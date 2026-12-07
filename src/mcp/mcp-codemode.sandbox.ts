import quickJsEmscriptenModuleLoader from '@jitl/quickjs-wasmfile-release-sync/emscripten-module';
import {
  newQuickJSWASMModuleFromVariant,
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSSyncVariant,
  QuickJSWASMModule,
  RELEASE_SYNC,
} from 'quickjs-emscripten';
import { redactSecrets, sanitizeAndRedactValue } from './mcp-redaction';

export interface QuickJsSandboxLimits {
  readonly timeoutMs: number;
  readonly memoryMb: number;
  readonly maxOutputBytes: number;
  readonly maxSingleResultBytes?: number;
  readonly maxToolCalls: number;
  readonly maxCallConcurrency: number;
}

export type QuickJsSandboxStatus =
  'ok' | 'syntax_error' | 'runtime_error' | 'timeout' | 'output_too_large';

export interface QuickJsExecutionOutcome {
  readonly status: QuickJsSandboxStatus;
  readonly result: unknown;
  readonly stdout: string;
  readonly errorType?: string;
  readonly errorMessage?: string;
  readonly errorDetails?: unknown;
  readonly elapsedMs: number;
  readonly toolsCalled: string[];
  readonly lastToolError?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

export class McpSandboxToolError extends Error {
  readonly code?: string;
  readonly details?: unknown;

  constructor(message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'McpSandboxToolError';
    this.code = code;
    this.details = details;
  }
}

export interface ExecuteQuickJsOptions {
  readonly code: string;
  readonly callTool: (name: string, args: unknown) => Promise<unknown>;
  readonly limits: QuickJsSandboxLimits;
}

const DEFAULT_STACK_BYTES = 128 * 1024;
const MAX_PENDING_JOB_STEPS = 10_000;
const DEFAULT_SINGLE_RESULT_BYTES = 16 * 1024;

let quickJsModulePromise: Promise<QuickJSWASMModule> | null = null;

function loadQuickJsModule(): Promise<QuickJSWASMModule> {
  if (!quickJsModulePromise) {
    const cjsVariant: QuickJSSyncVariant = {
      type: 'sync',
      importFFI: () => RELEASE_SYNC.importFFI(),
      importModuleLoader: () => Promise.resolve(quickJsEmscriptenModuleLoader),
    };
    quickJsModulePromise = newQuickJSWASMModuleFromVariant(cjsVariant).catch(
      (err: unknown) => {
        quickJsModulePromise = null;
        throw err;
      },
    );
  }
  return quickJsModulePromise;
}

function safeJsonEncode(value: unknown): string {
  const normalized = value === undefined ? null : value;
  const serialized = JSON.stringify(normalized) ?? 'null';
  return serialized.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function formatDumpedError(dumped: unknown): string {
  if (typeof dumped === 'string') return dumped;
  if (
    typeof dumped === 'object' &&
    dumped !== null &&
    'message' in dumped &&
    typeof (dumped as { message?: unknown }).message === 'string'
  ) {
    return (dumped as { message: string }).message;
  }
  try {
    return JSON.stringify(dumped) ?? 'Sandbox error';
  } catch {
    return 'Sandbox error';
  }
}

function drainPendingJobs(rt: QuickJSRuntime, vm: QuickJSContext): void {
  let steps = 0;
  while (rt.hasPendingJob()) {
    steps += 1;
    if (steps > MAX_PENDING_JOB_STEPS) {
      throw new Error('QuickJS microtask queue limit exceeded.');
    }
    const jobRes = rt.executePendingJobs(1);
    if (jobRes.error) {
      const dumped = vm.dump(jobRes.error) as unknown;
      jobRes.error.dispose();
      throw new Error(redactSecrets(formatDumpedError(dumped)));
    }
  }
}

function injectConsole(
  vm: QuickJSContext,
  stdoutParts: string[],
  getStdoutLen: () => number,
  addStdoutLen: (delta: number) => void,
  maxStdoutBytes: number,
): void {
  const consoleHandle = vm.newObject();
  const appendLog = (args: QuickJSHandle[]): void => {
    if (getStdoutLen() >= maxStdoutBytes) return;
    const formatted = args
      .map((arg) => {
        const dumped = vm.dump(arg) as unknown;
        if (typeof dumped === 'string') return dumped;
        try {
          return JSON.stringify(dumped);
        } catch {
          return String(dumped);
        }
      })
      .join(' ');
    const cleaned = redactSecrets(formatted) + '\n';
    const remaining = maxStdoutBytes - getStdoutLen();
    if (remaining <= 0) return;
    const slice = cleaned.slice(0, remaining);
    stdoutParts.push(slice);
    addStdoutLen(slice.length);
  };

  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const fn = vm.newFunction(level, (...args: QuickJSHandle[]) => {
      appendLog(args);
    });
    vm.setProp(consoleHandle, level, fn);
    fn.dispose();
  }

  vm.setProp(vm.global, 'console', consoleHandle);
  consoleHandle.dispose();
}

/**
 * Execute untrusted guest JavaScript inside a brand-new per-request QuickJS WASM runtime.
 * The runtime and context are always disposed in `finally` to prevent cross-tenant state or handle leaks.
 */
export async function executeQuickJsCode(
  options: ExecuteQuickJsOptions,
): Promise<QuickJsExecutionOutcome> {
  const startedAt = Date.now();
  const { code, limits } = options;
  const maxOutputBytes = Math.max(256, limits.maxOutputBytes);
  const maxSingleResultBytes = Math.max(
    512,
    limits.maxSingleResultBytes ?? DEFAULT_SINGLE_RESULT_BYTES,
  );
  const maxStdoutChars = Math.min(maxOutputBytes, 8192);
  const maxCallConcurrency = Math.max(1, limits.maxCallConcurrency);

  const QuickJS = await loadQuickJsModule();
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(Math.max(1, limits.memoryMb) * 1024 * 1024);
  rt.setMaxStackSize(DEFAULT_STACK_BYTES);

  let timedOut = false;
  let disposed = false;
  const deadline = startedAt + Math.max(10, limits.timeoutMs);
  rt.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const vm = rt.newContext();
  const activeDeferreds = new Set<QuickJSDeferredPromise>();
  const trackedHandles = new Set<QuickJSHandle>();
  const trackHandle = <T extends QuickJSHandle>(handle: T): T => {
    trackedHandles.add(handle);
    return handle;
  };
  const disposeHandle = (handle: QuickJSHandle | null | undefined): void => {
    if (!handle) return;
    trackedHandles.delete(handle);
    try {
      if (handle !== vm.undefined && handle.alive) {
        handle.dispose();
      }
    } catch {
      // Safe best-effort teardown
    }
  };

  const stdoutParts: string[] = [];
  let stdoutChars = 0;
  const toolsCalled: string[] = [];
  let callsUsed = 0;
  let activeHostCalls = 0;
  const slotWaiters: Array<() => void> = [];
  const toolErrorRecords = new Map<
    string,
    { code?: string; message?: string; details?: unknown }
  >();
  let toolErrorSeq = 0;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let trackerSetFn: QuickJSHandle | null = null;
  let trackerGetFn: QuickJSHandle | null = null;
  let trackerThenFn: QuickJSHandle | null = null;
  let fatalAsyncError: unknown;
  let notifyAsyncAbort: ((reason: unknown) => void) | null = null;
  const asyncAbortPromise = new Promise<{ kind: 'abort'; error: unknown }>(
    (resolve) => {
      notifyAsyncAbort = (reason: unknown) => {
        if (fatalAsyncError === undefined) {
          fatalAsyncError = reason;
        }
        resolve({ kind: 'abort', error: reason });
      };
    },
  );

  const safeDrain = (): boolean => {
    if (disposed || timedOut || fatalAsyncError !== undefined) {
      return false;
    }
    try {
      drainPendingJobs(rt, vm);
      return true;
    } catch (drainErr: unknown) {
      notifyAsyncAbort?.(drainErr);
      return false;
    }
  };

  const acquireHostCallSlot = async (): Promise<void> => {
    if (activeHostCalls < maxCallConcurrency) {
      activeHostCalls += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      slotWaiters.push(() => {
        activeHostCalls += 1;
        resolve();
      });
    });
  };

  const releaseHostCallSlot = (): void => {
    activeHostCalls = Math.max(0, activeHostCalls - 1);
    const next = slotWaiters.shift();
    if (next && !disposed) {
      next();
    }
  };

  const rejectWithJsError = (
    deferred: QuickJSDeferredPromise,
    err: unknown,
  ): void => {
    if (disposed || timedOut) return;
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    const errHandle = vm.newError({
      name: err instanceof Error ? err.name : 'Error',
      message: msg,
    });
    if (err instanceof McpSandboxToolError) {
      toolErrorSeq += 1;
      const recordId = `ctm_err_${toolErrorSeq}`;
      toolErrorRecords.set(recordId, {
        code: err.code,
        message: msg,
        details: sanitizeAndRedactValue(err.details),
      });
      if (trackerSetFn) {
        const idHandle = vm.newString(recordId);
        const tagRes = vm.callFunction(
          trackerSetFn,
          vm.undefined,
          errHandle,
          idHandle,
        );
        idHandle.dispose();
        if (tagRes.error) {
          tagRes.error.dispose();
        } else {
          tagRes.value.dispose();
        }
      }
      if (err.code) {
        const codeHandle = vm.newString(err.code);
        vm.setProp(errHandle, 'code', codeHandle);
        codeHandle.dispose();
      }
      if (err.details !== undefined) {
        const jsonRes = vm.evalCode(
          `(${safeJsonEncode(sanitizeAndRedactValue(err.details))})`,
        );
        if (jsonRes.error) {
          jsonRes.error.dispose();
        } else {
          vm.setProp(errHandle, 'details', jsonRes.value);
          jsonRes.value.dispose();
        }
      }
    }
    deferred.reject(errHandle);
    errHandle.dispose();
  };

  const injectCallBridge = (globalName: string): void => {
    const fn = vm.newFunction(
      globalName,
      (nameHandle?: QuickJSHandle, argsHandle?: QuickJSHandle) => {
        const deferred = vm.newPromise();
        activeDeferreds.add(deferred);
        void deferred.settled.finally(() => {
          activeDeferreds.delete(deferred);
        });
        const dumpedName = nameHandle ? (vm.dump(nameHandle) as unknown) : '';
        const dumpedArgs = argsHandle ? (vm.dump(argsHandle) as unknown) : {};

        if (typeof dumpedName !== 'string' || !dumpedName.trim()) {
          const errHandle = vm.newError({
            name: 'TypeError',
            message: `${globalName}(name, args) requires a non-empty string tool name.`,
          });
          deferred.reject(errHandle);
          errHandle.dispose();
          void deferred.settled.then(() => {
            safeDrain();
          });
          return deferred.handle;
        }

        if (callsUsed >= limits.maxToolCalls) {
          const errHandle = vm.newError({
            name: 'Error',
            message: `Tool call limit exceeded (maximum ${limits.maxToolCalls} underlying calls per execute_code).`,
          });
          deferred.reject(errHandle);
          errHandle.dispose();
          void deferred.settled.then(() => {
            safeDrain();
          });
          return deferred.handle;
        }

        callsUsed += 1;
        const cleanName = dumpedName.trim();
        toolsCalled.push(cleanName);
        const safeArgs = sanitizeAndRedactValue(dumpedArgs ?? {});

        void (async () => {
          try {
            await acquireHostCallSlot();
            if (disposed || timedOut || fatalAsyncError !== undefined) return;
            try {
              const rawResult = await options.callTool(cleanName, safeArgs);
              if (disposed || timedOut || fatalAsyncError !== undefined) return;

              const safeResult = sanitizeAndRedactValue(rawResult);
              const jsonText = safeJsonEncode(safeResult);
              if (Buffer.byteLength(jsonText, 'utf8') > maxSingleResultBytes) {
                rejectWithJsError(
                  deferred,
                  new Error(
                    `Result from tool '${cleanName}' exceeded ${maxSingleResultBytes} bytes limit; query with narrower filters or pagination.`,
                  ),
                );
                safeDrain();
                return;
              }

              const parsed = vm.evalCode(`(${jsonText})`);
              if (parsed.error) {
                deferred.reject(parsed.error);
                parsed.error.dispose();
              } else {
                deferred.resolve(parsed.value);
                parsed.value.dispose();
              }
              safeDrain();
            } catch (err: unknown) {
              rejectWithJsError(deferred, err);
              safeDrain();
            } finally {
              releaseHostCallSlot();
            }
          } catch (fatalErr: unknown) {
            notifyAsyncAbort?.(fatalErr);
          }
        })();

        return deferred.handle;
      },
    );
    vm.setProp(vm.global, globalName, fn);
    fn.dispose();
  };

  try {
    const trackerRes = vm.evalCode(
      `(() => {
        const wm = new WeakMap();
        const apply = Reflect.apply;
        const wmSet = WeakMap.prototype.set;
        const wmGet = WeakMap.prototype.get;
        const pThen = Promise.prototype.then;
        return {
          set: (e, id) => {
            if (e && (typeof e === "object" || typeof e === "function")) {
              apply(wmSet, wm, [e, id]);
            }
          },
          get: (e) => (e && (typeof e === "object" || typeof e === "function"))
            ? (apply(wmGet, wm, [e]) ?? null)
            : null,
          then: (p, onFulfill, onReject) => apply(pThen, p, [onFulfill, onReject]),
        };
      })()`,
    );
    if (trackerRes.error) {
      trackerRes.error.dispose();
    } else {
      trackerSetFn = trackHandle(vm.getProp(trackerRes.value, 'set'));
      trackerGetFn = trackHandle(vm.getProp(trackerRes.value, 'get'));
      trackerThenFn = trackHandle(vm.getProp(trackerRes.value, 'then'));
      trackerRes.value.dispose();
    }

    injectConsole(
      vm,
      stdoutParts,
      () => stdoutChars,
      (delta) => {
        stdoutChars += delta;
      },
      maxStdoutChars,
    );
    injectCallBridge('callTool');
    injectCallBridge('call_tool');

    const wrappedSource = `(async () => {\n'use strict';\n${code}\n})()`;
    const evalOutcome = vm.evalCode(wrappedSource, 'mcp_execute_code.js');

    if (evalOutcome.error) {
      const dumpedErr = vm.dump(evalOutcome.error) as {
        name?: unknown;
        message?: unknown;
      };
      evalOutcome.error.dispose();
      const errName =
        typeof dumpedErr?.name === 'string' ? dumpedErr.name : 'Error';
      const errMsg = redactSecrets(formatDumpedError(dumpedErr));
      const isSyntax = errName === 'SyntaxError';
      const isTimeout =
        timedOut || errMsg.toLowerCase().includes('interrupted');
      return {
        status: isTimeout
          ? 'timeout'
          : isSyntax
            ? 'syntax_error'
            : 'runtime_error',
        result: null,
        stdout: redactSecrets(stdoutParts.join('')),
        errorType: errName,
        errorMessage: isTimeout
          ? `Execution timed out after ${limits.timeoutMs}ms.`
          : errMsg,
        elapsedMs: Date.now() - startedAt,
        toolsCalled,
      };
    }

    const promiseHandle = trackHandle(evalOutcome.value);
    let settledOutcome:
      | { kind: 'ok'; handle: QuickJSHandle }
      | { kind: 'err'; handle: QuickJSHandle }
      | null = null;
    let wakeRace: (() => void) | null = null;
    const settledRacePromise = new Promise<'settled'>((resolve) => {
      wakeRace = () => resolve('settled');
    });

    const resolveCb = trackHandle(
      vm.newFunction('__ctmResolve', (valHandle?: QuickJSHandle) => {
        if (!disposed && !settledOutcome) {
          settledOutcome = {
            kind: 'ok',
            handle: trackHandle(valHandle ? valHandle.dup() : vm.undefined),
          };
          wakeRace?.();
        }
      }),
    );
    const rejectCb = trackHandle(
      vm.newFunction('__ctmReject', (errHandle?: QuickJSHandle) => {
        if (!disposed && !settledOutcome) {
          settledOutcome = {
            kind: 'err',
            handle: trackHandle(errHandle ? errHandle.dup() : vm.undefined),
          };
          wakeRace?.();
        }
      }),
    );
    if (trackerThenFn) {
      const thenRes = vm.callFunction(
        trackerThenFn,
        vm.undefined,
        promiseHandle,
        resolveCb,
        rejectCb,
      );
      if (thenRes.error) {
        thenRes.error.dispose();
      } else {
        thenRes.value.dispose();
      }
    }
    disposeHandle(resolveCb);
    disposeHandle(rejectCb);

    let raceResult: 'settled' | 'timeout' | { kind: 'abort'; error: unknown };
    try {
      if (timedOut) {
        return {
          status: 'timeout',
          result: null,
          stdout: redactSecrets(stdoutParts.join('')),
          errorType: 'TimeoutError',
          errorMessage: `Execution timed out after ${limits.timeoutMs}ms.`,
          elapsedMs: Date.now() - startedAt,
          toolsCalled,
        };
      }
      safeDrain();
      const remainingMs = Math.max(10, deadline - Date.now());
      raceResult =
        fatalAsyncError !== undefined
          ? { kind: 'abort', error: fatalAsyncError }
          : settledOutcome !== null
            ? 'settled'
            : await Promise.race([
                settledRacePromise,
                asyncAbortPromise,
                new Promise<'timeout'>((resolve) => {
                  timeoutTimer = setTimeout(() => {
                    timedOut = true;
                    resolve('timeout');
                  }, remainingMs);
                }),
              ]);
    } finally {
      disposeHandle(promiseHandle);
    }

    if (typeof raceResult === 'object' && raceResult.kind === 'abort') {
      throw raceResult.error instanceof Error
        ? raceResult.error
        : new Error(String(raceResult.error));
    }

    if (raceResult === 'timeout' || timedOut) {
      return {
        status: 'timeout',
        result: null,
        stdout: redactSecrets(stdoutParts.join('')),
        errorType: 'TimeoutError',
        errorMessage: `Execution timed out after ${limits.timeoutMs}ms.`,
        elapsedMs: Date.now() - startedAt,
        toolsCalled,
      };
    }

    if (!settledOutcome) {
      throw new Error('QuickJS execution settled without an outcome.');
    }

    const activeOutcome = settledOutcome as
      | { kind: 'ok'; handle: QuickJSHandle }
      | { kind: 'err'; handle: QuickJSHandle };

    if (activeOutcome.kind === 'err') {
      let dumpedErr: {
        name?: unknown;
        message?: unknown;
        code?: unknown;
        details?: unknown;
      };
      let matchedToolError:
        { code?: string; message?: string; details?: unknown } | undefined;
      try {
        if (trackerGetFn) {
          const lookupRes = vm.callFunction(
            trackerGetFn,
            vm.undefined,
            activeOutcome.handle,
          );
          if (lookupRes.error) {
            lookupRes.error.dispose();
          } else {
            const recordId = vm.dump(lookupRes.value) as unknown;
            lookupRes.value.dispose();
            if (typeof recordId === 'string') {
              matchedToolError = toolErrorRecords.get(recordId);
            }
          }
        }
        dumpedErr = vm.dump(activeOutcome.handle) as {
          name?: unknown;
          message?: unknown;
          code?: unknown;
          details?: unknown;
        };
      } finally {
        disposeHandle(activeOutcome.handle);
      }

      const errName =
        typeof dumpedErr?.name === 'string' ? dumpedErr.name : 'Error';
      const errMsg = redactSecrets(formatDumpedError(dumpedErr));
      const errDetails =
        matchedToolError !== undefined ? matchedToolError.details : undefined;
      const isTimeout =
        timedOut || errMsg.toLowerCase().includes('interrupted');
      return {
        status: isTimeout ? 'timeout' : 'runtime_error',
        result: null,
        stdout: redactSecrets(stdoutParts.join('')),
        errorType: isTimeout ? 'TimeoutError' : errName,
        errorMessage: isTimeout
          ? `Execution timed out after ${limits.timeoutMs}ms.`
          : errMsg,
        errorDetails: errDetails,
        elapsedMs: Date.now() - startedAt,
        toolsCalled,
        lastToolError: isTimeout ? undefined : matchedToolError,
      };
    }

    let rawValue: unknown;
    try {
      rawValue = vm.dump(activeOutcome.handle) as unknown;
    } finally {
      disposeHandle(activeOutcome.handle);
    }

    const cleanResult = sanitizeAndRedactValue(rawValue);
    const cleanStdout = redactSecrets(stdoutParts.join(''));
    const outPayloadText =
      cleanResult === undefined ? '' : safeJsonEncode(cleanResult);
    const totalBytes =
      Buffer.byteLength(outPayloadText, 'utf8') +
      Buffer.byteLength(cleanStdout, 'utf8');

    if (totalBytes > maxOutputBytes) {
      return {
        status: 'output_too_large',
        result: null,
        stdout: '',
        errorType: 'OutputTooLargeError',
        errorMessage: `Sandbox output (${totalBytes} bytes) exceeded the ${maxOutputBytes}-byte limit. Filter or aggregate results before returning.`,
        elapsedMs: Date.now() - startedAt,
        toolsCalled,
      };
    }

    return {
      status: 'ok',
      result: cleanResult ?? null,
      stdout: cleanStdout,
      elapsedMs: Date.now() - startedAt,
      toolsCalled,
    };
  } catch (err: unknown) {
    const errMsg = redactSecrets(
      err instanceof Error ? err.message : String(err),
    );
    const isTimeout = timedOut || errMsg.toLowerCase().includes('interrupted');
    return {
      status: isTimeout ? 'timeout' : 'runtime_error',
      result: null,
      stdout: redactSecrets(stdoutParts.join('')),
      errorType: isTimeout ? 'TimeoutError' : 'RuntimeError',
      errorMessage: isTimeout
        ? `Execution timed out after ${limits.timeoutMs}ms.`
        : errMsg,
      elapsedMs: Date.now() - startedAt,
      toolsCalled,
    };
  } finally {
    disposed = true;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    while (slotWaiters.length > 0) {
      slotWaiters.shift();
    }
    for (const handle of trackedHandles) {
      try {
        if (handle !== vm.undefined && handle.alive) {
          handle.dispose();
        }
      } catch {
        // Safe best-effort teardown
      }
    }
    trackedHandles.clear();
    trackerSetFn = null;
    trackerGetFn = null;
    trackerThenFn = null;
    for (const deferred of activeDeferreds) {
      try {
        deferred.dispose();
      } catch {
        // Already disposed/settled
      }
    }
    activeDeferreds.clear();
    try {
      vm.dispose();
    } catch {
      // Safe best-effort teardown
    }
    try {
      rt.dispose();
    } catch {
      // Safe best-effort teardown
    }
  }
}
