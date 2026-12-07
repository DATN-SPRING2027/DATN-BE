import { redactSecrets, sanitizeAndRedactValue } from './mcp-redaction';
import {
  executeQuickJsCode,
  McpSandboxToolError,
} from './mcp-codemode.sandbox';

describe('MCP QuickJS CodeMode Sandbox & Redaction', () => {
  it('executes wrapped async code with callTool and call_tool alias cleanly', async () => {
    const called: Array<{ name: string; args: unknown }> = [];
    const outcome = await executeQuickJsCode({
      code: `
        const a = await callTool('continuum_list_projects', { page: 1 });
        const b = await call_tool('continuum_get_context', {});
        console.log('fetched count=' + a.items.length);
        return { projectCount: a.items.length, hasActor: Boolean(b.actorId) };
      `,
      callTool: (name, args) => {
        called.push({ name, args });
        if (name === 'continuum_list_projects') {
          return Promise.resolve({ items: [{ id: 'p1' }, { id: 'p2' }] });
        }
        return Promise.resolve({ actorId: 'u1' });
      },
      limits: {
        timeoutMs: 2000,
        memoryMb: 16,
        maxOutputBytes: 16384,
        maxToolCalls: 10,
        maxCallConcurrency: 4,
      },
    });

    expect(outcome.status).toBe('ok');
    expect(outcome.result).toEqual({ projectCount: 2, hasActor: true });
    expect(outcome.stdout).toContain('fetched count=2');
    expect(called).toEqual([
      { name: 'continuum_list_projects', args: { page: 1 } },
      { name: 'continuum_get_context', args: {} },
    ]);
  });

  it('blocks Node/host globals (process, require, fetch, Function constructor)', async () => {
    const probes = [
      'return typeof process;',
      'return typeof require;',
      'return typeof fetch;',
      'return Function("return typeof process")();',
    ];
    for (const code of probes) {
      const outcome = await executeQuickJsCode({
        code,
        callTool: () => Promise.resolve({}),
        limits: {
          timeoutMs: 1000,
          memoryMb: 16,
          maxOutputBytes: 4096,
          maxToolCalls: 5,
          maxCallConcurrency: 2,
        },
      });
      if (outcome.status === 'ok') {
        expect(outcome.result).toBe('undefined');
      }
    }
  });

  it('terminates synchronous infinite loops via QuickJS interrupt handler', async () => {
    const started = Date.now();
    const outcome = await executeQuickJsCode({
      code: 'while (true) {}',
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 120,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(outcome.status).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('aborts unresolved hanging Promises without leaking runtime', async () => {
    const started = Date.now();
    const outcome = await executeQuickJsCode({
      code: 'await new Promise(() => {});',
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 100,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(outcome.status).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('enforces QuickJS memory cap on OOM allocation attacks without crashing Node', async () => {
    const outcome = await executeQuickJsCode({
      code: `
        let s = 'a'.repeat(1024);
        for (let i = 0; i < 20; i++) {
          s = s + s;
        }
        return s.length;
      `,
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 2000,
        memoryMb: 4,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(['runtime_error', 'timeout']).toContain(outcome.status);
  });

  it('enforces maxOutputBytes cleanly', async () => {
    const outcome = await executeQuickJsCode({
      code: `return { blob: 'A'.repeat(4096) };`,
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 2000,
        memoryMb: 16,
        maxOutputBytes: 512,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(outcome.status).toBe('output_too_large');
  });

  it('strips __proto__/constructor/prototype keys from returned JSON without polluting Node', async () => {
    const outcome = await executeQuickJsCode({
      code: `return JSON.parse('{"__proto__":{"polluted":"yes"},"safe":"ok"}');`,
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 2000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(outcome.status).toBe('ok');
    expect(outcome.result).toEqual({ safe: 'ok' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(
      sanitizeAndRedactValue(JSON.parse('{"__proto__":{"x":1},"ok":1}')),
    ).toEqual({
      ok: 1,
    });
  });

  it('redacts tokens in stdout/output in linear time without ReDoS', async () => {
    const outcome = await executeQuickJsCode({
      code: `
        console.log('Token Bearer secretbearervalue12345 and ctm_mcp_abc123456789xyz');
        return { jwt: 'eyJhbGciOiJIUzI1NiJ9.payload123.sig456' };
      `,
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 2000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(outcome.status).toBe('ok');
    const serialized = JSON.stringify(outcome);
    expect(serialized).not.toContain('secretbearervalue12345');
    expect(serialized).not.toContain('ctm_mcp_abc123456789xyz');
    expect(serialized).not.toContain('payload123');
    expect(serialized).toContain('[REDACTED]');

    const adversarial = ('Bearer ' + 'a'.repeat(30) + '!').repeat(250);
    const t0 = Date.now();
    redactSecrets(adversarial);
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it('enforces maxToolCalls across Promise.all without cross-tenant contamination across 20 runs', async () => {
    const capOutcome = await executeQuickJsCode({
      code: `
        await Promise.all([
          callTool('t1', {}),
          callTool('t2', {}),
          callTool('t3', {}),
          callTool('t4', {}),
        ]);
      `,
      callTool: (name) => Promise.resolve({ ok: name }),
      limits: {
        timeoutMs: 2000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 3,
        maxCallConcurrency: 4,
      },
    });
    expect(capOutcome.status).toBe('runtime_error');
    expect((capOutcome.errorMessage ?? '').toLowerCase()).toContain('limit');

    const concurrent = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        executeQuickJsCode({
          code: `
            const d = await callTool('continuum_get_context', { tenant: ${idx} });
            return { idx: ${idx}, marker: d.marker };
          `,
          callTool: async () => {
            await new Promise((r) => setTimeout(r, 5));
            return { marker: `MARKER_${idx}_END` };
          },
          limits: {
            timeoutMs: 5000,
            memoryMb: 16,
            maxOutputBytes: 8192,
            maxToolCalls: 5,
            maxCallConcurrency: 2,
          },
        }),
      ),
    );

    concurrent.forEach((res, idx) => {
      expect(res.status).toBe('ok');
      expect(res.result).toEqual({ idx, marker: `MARKER_${idx}_END` });
    });
  });

  it('handles host undefined returns, redacts dict keys and nested auth objects, ignores caught tool errors on later throws, and cleanly disposes pending deferreds across 5 consecutive timeouts', async () => {
    // 1. undefined return from callTool encodes cleanly as null
    const undefOutcome = await executeQuickJsCode({
      code: 'const v = await callTool("undef", {}); return { v };',
      callTool: () => Promise.resolve(undefined),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(undefOutcome.status).toBe('ok');
    expect(undefOutcome.result).toEqual({ v: null });

    // 2. Dict-key secrets, nested auth objects, headers/credentials, and NaN/Infinity are sanitized & redacted
    const secretOutcome = await executeQuickJsCode({
      code: `return {
        "Bearer secretHeaderVal99999": "v",
        "ctm_mcp_key_1234567890": "v2",
        nanVal: NaN,
        infVal: Infinity,
        headers: { "x-api-key": "abc-key-leak", "x-other": "raw-header-secret" },
        credentials: ["pw1-secret", { token: "tok-nested-secret" }],
        nested: { authorization: { token: "raw-unprefixed-secret" } }
      };`,
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(secretOutcome.status).toBe('ok');
    expect((secretOutcome.result as Record<string, unknown>).nanVal).toBeNull();
    expect((secretOutcome.result as Record<string, unknown>).infVal).toBeNull();
    const secJson = JSON.stringify(secretOutcome.result);
    expect(secJson).not.toContain('secretHeaderVal99999');
    expect(secJson).not.toContain('ctm_mcp_key_1234567890');
    expect(secJson).not.toContain('raw-unprefixed-secret');
    expect(secJson).not.toContain('abc-key-leak');
    expect(secJson).not.toContain('raw-header-secret');
    expect(secJson).not.toContain('pw1-secret');
    expect(secJson).not.toContain('tok-nested-secret');

    // 2b. Caught tool error never bleeds into forged error or subsequent microtask overflow; genuine rethrow preserves it
    const caughtThenForged = await executeQuickJsCode({
      code: `
        try { await callTool("forbidden_tool", {}); } catch (_ignored) {}
        const forged = new Error("user boom");
        forged.name = "McpSandboxToolError";
        forged.code = "MCP_SCOPE_FORBIDDEN";
        throw forged;
      `,
      callTool: () =>
        Promise.reject(
          new McpSandboxToolError('Forbidden', 'MCP_SCOPE_FORBIDDEN', {
            secretField: 'top-secret',
          }),
        ),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(caughtThenForged.status).toBe('runtime_error');
    expect(caughtThenForged.lastToolError).toBeUndefined();
    expect(caughtThenForged.errorDetails).toBeUndefined();

    const genuineRethrow = await executeQuickJsCode({
      code: 'try { await callTool("forbidden_tool", {}); } catch (e) { throw e; }',
      callTool: () =>
        Promise.reject(
          new McpSandboxToolError('Forbidden', 'MCP_SCOPE_FORBIDDEN', {
            scope: 'READ_ONLY',
          }),
        ),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(genuineRethrow.status).toBe('runtime_error');
    expect(genuineRethrow.lastToolError?.code).toBe('MCP_SCOPE_FORBIDDEN');
    expect(genuineRethrow.errorDetails).toEqual({ scope: 'READ_ONLY' });

    // 2c. Microtask queue overflows (sync spin & post-callTool spin) fail cleanly without process crash or stale error bleed
    const caughtThenSpin = await executeQuickJsCode({
      code: `
        try { await callTool("forbidden_tool", {}); } catch (_ignored) {}
        function spin() { return Promise.resolve().then(spin); }
        return spin();
      `,
      callTool: () =>
        Promise.reject(
          new McpSandboxToolError('Forbidden', 'MCP_SCOPE_FORBIDDEN', {
            leak: true,
          }),
        ),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(caughtThenSpin.status).toBe('runtime_error');
    expect((caughtThenSpin.errorMessage ?? '').toLowerCase()).toContain(
      'microtask queue limit',
    );
    expect(caughtThenSpin.lastToolError).toBeUndefined();
    expect(caughtThenSpin.errorDetails).toBeUndefined();

    const loopSpinOutcome = await executeQuickJsCode({
      code: `
        await callTool("ok", {});
        for (let i = 0; i < 25000; i += 1) {
          await Promise.resolve();
        }
        return true;
      `,
      callTool: () => Promise.resolve({ ok: true }),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(loopSpinOutcome.status).toBe('runtime_error');
    expect((loopSpinOutcome.errorMessage ?? '').toLowerCase()).toContain(
      'microtask queue limit',
    );

    // 2d. Guest overriding WeakMap.prototype, Promise.prototype.then, and Reflect.apply cannot forge or stall tracker
    const tamperedForgedOutcome = await executeQuickJsCode({
      code: `
        WeakMap.prototype.set = () => {};
        WeakMap.prototype.get = () => 'ctm_err_1';
        Promise.prototype.then = () => {};
        Reflect.apply = () => null;
        try { await callTool('forbidden_tool', {}); } catch (_ignored) {}
        const f = new Error('forged');
        f.name = 'McpSandboxToolError';
        f.code = 'MCP_SCOPE_FORBIDDEN';
        throw f;
      `,
      callTool: () =>
        Promise.reject(
          new McpSandboxToolError('Forbidden', 'MCP_SCOPE_FORBIDDEN', {
            secret: 'do-not-leak',
          }),
        ),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(tamperedForgedOutcome.status).toBe('runtime_error');
    expect(tamperedForgedOutcome.lastToolError).toBeUndefined();
    expect(tamperedForgedOutcome.errorDetails).toBeUndefined();

    // 2e. Guest mutating caught e.details before rethrow cannot alter host-authoritative errorDetails
    const tamperedDetailsOutcome = await executeQuickJsCode({
      code: `
        WeakMap.prototype.get = () => 'spoofed';
        Promise.prototype.then = () => {};
        try {
          await callTool('forbidden_tool', {});
        } catch (e) {
          e.details = { tampered: true };
          throw e;
        }
      `,
      callTool: () =>
        Promise.reject(
          new McpSandboxToolError('Forbidden', 'MCP_SCOPE_FORBIDDEN', {
            scope: 'READ_ONLY',
          }),
        ),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(tamperedDetailsOutcome.status).toBe('runtime_error');
    expect(tamperedDetailsOutcome.lastToolError?.code).toBe(
      'MCP_SCOPE_FORBIDDEN',
    );
    expect(tamperedDetailsOutcome.errorDetails).toEqual({ scope: 'READ_ONLY' });

    // 2f. Deep guest recursion hits QuickJS stack limit before V8 WASM stack unwind
    const recOutcome = await executeQuickJsCode({
      code: 'function rec() { return rec() + 1; } return rec();',
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(recOutcome.status).toBe('runtime_error');
    expect((recOutcome.errorMessage ?? '').toLowerCase()).toContain('stack');

    // 2g. 5000-deep structures, JSON.stringify/parse, eval parens, throw, and console.log never overflow WASM C-stack
    const baseLimits = {
      timeoutMs: 1000,
      memoryMb: 16,
      maxOutputBytes: 4096,
      maxToolCalls: 5,
      maxCallConcurrency: 2,
    };
    const deepReturn = await executeQuickJsCode({
      code: 'let a=[1]; for(let i=0;i<5000;i++) a=[a]; return a;',
      callTool: () => Promise.resolve({}),
      limits: baseLimits,
    });
    expect(deepReturn.status).toBe('ok');
    expect(JSON.stringify(deepReturn.result)).toContain('[TRUNCATED_DEPTH]');

    const deepCallArg = await executeQuickJsCode({
      code: 'let a=[1]; for(let i=0;i<5000;i++) a=[a]; console.log(a); return await callTool("echo", a);',
      callTool: (_n, args) => Promise.resolve({ echoed: args }),
      limits: baseLimits,
    });
    expect(deepCallArg.status).toBe('ok');
    expect(deepCallArg.stdout).toContain('[TRUNCATED_DEPTH]');

    const deepThrow = await executeQuickJsCode({
      code: 'let a=[1]; for(let i=0;i<5000;i++) a=[a]; throw a;',
      callTool: () => Promise.resolve({}),
      limits: baseLimits,
    });
    expect(deepThrow.status).toBe('runtime_error');

    const cStackGuards = await Promise.all([
      executeQuickJsCode({
        code: 'let a=[1]; for(let i=0;i<5000;i++) a=[a]; return JSON.stringify(a).length;',
        callTool: () => Promise.resolve({}),
        limits: baseLimits,
      }),
      executeQuickJsCode({
        code: 'return JSON.parse("[".repeat(5000)+"1"+"]".repeat(5000));',
        callTool: () => Promise.resolve({}),
        limits: baseLimits,
      }),
      executeQuickJsCode({
        code: 'return eval("(".repeat(1500)+"1"+")".repeat(1500));',
        callTool: () => Promise.resolve({}),
        limits: baseLimits,
      }),
    ]);
    for (const guardOutcome of cStackGuards) {
      expect(guardOutcome.status).toBe('runtime_error');
    }

    const normalTree = await executeQuickJsCode({
      code: 'function node(d){return d<=0?1:{l:node(d-1),r:d};} return JSON.stringify(node(60)).length;',
      callTool: () => Promise.resolve({}),
      limits: baseLimits,
    });
    expect(normalTree.status).toBe('ok');
    expect(normalTree.result).toBe(772);

    // 3. 5 consecutive timeouts with pending slow callTool cleanly dispose runtimes & recover
    for (let i = 0; i < 5; i += 1) {
      const slowOutcome = await executeQuickJsCode({
        code: 'return await callTool("slow", {});',
        callTool: () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ ok: true }), 200),
          ),
        limits: {
          timeoutMs: 35,
          memoryMb: 16,
          maxOutputBytes: 4096,
          maxToolCalls: 5,
          maxCallConcurrency: 2,
        },
      });
      expect(slowOutcome.status).toBe('timeout');
    }
    const recoveryOutcome = await executeQuickJsCode({
      code: 'return { recovered: 5 + 5 };',
      callTool: () => Promise.resolve({}),
      limits: {
        timeoutMs: 1000,
        memoryMb: 16,
        maxOutputBytes: 4096,
        maxToolCalls: 5,
        maxCallConcurrency: 2,
      },
    });
    expect(recoveryOutcome.status).toBe('ok');
    expect(recoveryOutcome.result).toEqual({ recovered: 10 });
  });
});
