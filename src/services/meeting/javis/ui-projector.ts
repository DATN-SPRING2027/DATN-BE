export interface JavisUiKpiMetric {
  key: 'total' | 'done' | 'in_progress' | 'blocked' | 'overdue';
  count: number;
}

export interface JavisUiTaskRow {
  id: string;
  key: string;
  title: string;
  status: string;
  priority?: string;
  dueDate?: string | null;
}

export interface JavisUiReceiptItem {
  tool: string;
  ok: boolean;
  entityKind: 'task' | 'work_note' | 'work_report' | 'document' | 'other';
  id?: string;
  key?: string;
  title: string;
  status?: string;
  priority?: string;
}

export type JavisUiBlock =
  | {
      kind: 'kpi_strip';
      metrics: JavisUiKpiMetric[];
    }
  | {
      kind: 'task_list';
      totalShown: number;
      totalAvailable: number;
      items: JavisUiTaskRow[];
    }
  | {
      kind: 'receipt_list';
      items: JavisUiReceiptItem[];
    };

export interface JavisCompactCitation {
  ref: string;
  kind: 'document' | 'operational' | 'session';
  title: string;
  subtitle?: string;
  snippet: string;
  documentId?: string;
  tool?: string;
}

export interface ProjectedTurnPacket {
  v: 1;
  type: 'javis.turn.final';
  turnId: string;
  scope: 'ROOM' | 'PRIVATE';
  speakerId: string;
  speakerName: string;
  output: string;
  uiBlocks: JavisUiBlock[];
  citationMap: Record<string, JavisCompactCitation>;
  citations: Array<Record<string, unknown>>;
  tsMs: number;
}

const MAX_PROJECTED_BYTES = 12_288;

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function extractPartialItemsArray(raw: string): Array<Record<string, unknown>> {
  const idx = raw.indexOf('"items"');
  if (idx < 0) return [];
  const bracketStart = raw.indexOf('[', idx);
  if (bracketStart < 0) return [];
  const items: Array<Record<string, unknown>> = [];
  let depth = 0;
  let objStart = -1;
  let inString = false;
  let escapeNext = false;
  for (let i = bracketStart + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart >= 0) {
        try {
          const parsed: unknown = JSON.parse(raw.slice(objStart, i + 1));
          if (isRecord(parsed)) items.push(parsed);
        } catch {
          // ignore malformed partial item
        }
        objStart = -1;
      }
    } else if (ch === ']' && depth === 0) {
      break;
    }
  }
  return items;
}

function tryParseJson(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim().startsWith('{')) return null;
  try {
    const clean = raw.replace(/\.\.\.\s*\[truncated\]$/i, '');
    const parsed: unknown = JSON.parse(clean);
    return isRecord(parsed) ? parsed : null;
  } catch {
    const recoveredItems = extractPartialItemsArray(raw);
    if (recoveredItems.length > 0) {
      return { items: recoveredItems };
    }
    return null;
  }
}

function inferEntityKind(toolName: string): JavisUiReceiptItem['entityKind'] {
  if (toolName.includes('task')) return 'task';
  if (toolName.includes('work_note')) return 'work_note';
  if (toolName.includes('work_report')) return 'work_report';
  if (toolName.includes('document')) return 'document';
  return 'other';
}

export function projectTurnUiPayload(input: {
  turnId: string;
  scope: 'ROOM' | 'PRIVATE';
  speakerId: string;
  speakerName: string;
  output: string;
  citations: unknown[];
  sessionCitations?: unknown[];
  steps?: Array<Record<string, unknown>>;
  tsMs?: number;
}): ProjectedTurnPacket {
  const citationMap: Record<string, JavisCompactCitation> = {};
  const uiBlocks: JavisUiBlock[] = [];
  let kpiAdded = false;
  let taskListAdded = false;

  for (const rawCit of input.citations) {
    if (!isRecord(rawCit)) continue;

    // 1. Operational [R#] citation
    if (
      rawCit.provenance === 'operational_live' &&
      typeof rawCit.ref === 'string'
    ) {
      const ref = rawCit.ref.toUpperCase();
      const tool =
        typeof rawCit.tool === 'string' ? rawCit.tool : 'operational';
      const summaryStr =
        typeof rawCit.summary === 'string' ? rawCit.summary : '';
      citationMap[ref] = {
        ref,
        kind: 'operational',
        title: tool.replace(/^continuum_/, '').replace(/_/g, ' '),
        tool,
        snippet: summaryStr.slice(0, 260),
      };

      const parsed = tryParseJson(summaryStr);
      if (parsed && !kpiAdded && typeof parsed.total === 'number') {
        const byStatus = Array.isArray(parsed.byStatus) ? parsed.byStatus : [];
        const statusCount = (key: string): number => {
          const found = byStatus.find(
            (s) => isRecord(s) && s.key === key && typeof s.count === 'number',
          ) as { count?: number } | undefined;
          return found?.count ?? 0;
        };
        const metrics: JavisUiKpiMetric[] = [
          { key: 'total', count: parsed.total },
          { key: 'done', count: statusCount('DONE') },
          { key: 'in_progress', count: statusCount('IN_PROGRESS') },
          { key: 'blocked', count: statusCount('BLOCKED') },
          ...(typeof parsed.overdue === 'number' && parsed.overdue > 0
            ? [{ key: 'overdue' as const, count: parsed.overdue }]
            : []),
        ];
        uiBlocks.push({ kind: 'kpi_strip', metrics });
        kpiAdded = true;
      }

      if (parsed && !taskListAdded && Array.isArray(parsed.items)) {
        const taskCandidates = parsed.items.filter(
          (it): it is Record<string, unknown> =>
            isRecord(it) &&
            typeof it.title === 'string' &&
            typeof it.status === 'string',
        );
        if (taskCandidates.length > 0) {
          if (!kpiAdded) {
            const nowMs = Date.now();
            let doneCount = 0;
            let inProgressCount = 0;
            let blockedCount = 0;
            let overdueCount = 0;
            for (const item of taskCandidates) {
              const st = String(item.status).toUpperCase();
              if (st === 'DONE' || st === 'COMPLETED') {
                doneCount++;
              } else if (st === 'IN_PROGRESS' || st === 'IN_REVIEW') {
                inProgressCount++;
              } else if (st === 'BLOCKED') {
                blockedCount++;
              }
              if (
                st !== 'DONE' &&
                st !== 'COMPLETED' &&
                st !== 'CANCELLED' &&
                typeof item.dueDate === 'string'
              ) {
                const dueMs = Date.parse(item.dueDate);
                if (Number.isFinite(dueMs) && dueMs < nowMs) {
                  overdueCount++;
                }
              }
            }
            uiBlocks.push({
              kind: 'kpi_strip',
              metrics: [
                { key: 'total', count: taskCandidates.length },
                { key: 'done', count: doneCount },
                { key: 'in_progress', count: inProgressCount },
                { key: 'blocked', count: blockedCount },
                ...(overdueCount > 0
                  ? [{ key: 'overdue' as const, count: overdueCount }]
                  : []),
              ],
            });
            kpiAdded = true;
          }
          const sliced: JavisUiTaskRow[] = taskCandidates
            .slice(0, 6)
            .map((it) => ({
              id: typeof it.id === 'string' ? it.id.slice(0, 32) : '',
              key: typeof it.key === 'string' ? it.key.slice(0, 20) : '',
              title: String(it.title).slice(0, 96),
              status: String(it.status).slice(0, 24),
              ...(typeof it.priority === 'string'
                ? { priority: it.priority.slice(0, 16) }
                : {}),
              ...(typeof it.dueDate === 'string'
                ? { dueDate: it.dueDate.slice(0, 24) }
                : {}),
            }));
          uiBlocks.push({
            kind: 'task_list',
            totalShown: sliced.length,
            totalAvailable: taskCandidates.length,
            items: sliced,
          });
          taskListAdded = true;
        }
      }
      continue;
    }

    // 2. Project Document [n] citation
    if (typeof rawCit.n === 'number') {
      const ref = String(rawCit.n);
      const docName =
        (typeof rawCit.document_name === 'string' &&
          rawCit.document_name.trim()) ||
        (typeof rawCit.title === 'string' && rawCit.title.trim()) ||
        `Document ${ref}`;
      const heading =
        typeof rawCit.heading === 'string' && rawCit.heading.trim()
          ? rawCit.heading.trim()
          : undefined;
      const snippet =
        typeof rawCit.snippet === 'string'
          ? rawCit.snippet.slice(0, 280)
          : typeof rawCit.content === 'string'
            ? rawCit.content.slice(0, 280)
            : '';
      citationMap[ref] = {
        ref,
        kind: 'document',
        title: docName.slice(0, 120),
        ...(heading ? { subtitle: heading.slice(0, 100) } : {}),
        snippet,
        ...(typeof rawCit.document_id === 'string'
          ? { documentId: rawCit.document_id.slice(0, 32) }
          : {}),
      };
    }
  }

  for (const rawSess of input.sessionCitations ?? []) {
    if (!isRecord(rawSess) || typeof rawSess.ref !== 'string') continue;
    const ref = rawSess.ref.toUpperCase();
    const snippet =
      typeof rawSess.snippet === 'string'
        ? rawSess.snippet.slice(0, 260)
        : typeof rawSess.content === 'string'
          ? rawSess.content.slice(0, 260)
          : '';
    citationMap[ref] = {
      ref,
      kind: 'session',
      title: `Meeting memory ${ref}`,
      snippet,
    };
  }

  // 3. Extract committed operational receipts (from confirmed proposals or native DRAFT saves)
  const receipts: JavisUiReceiptItem[] = [];
  for (const step of input.steps ?? []) {
    if (!isRecord(step)) continue;
    if (
      step.kind === 'operational_proposal' &&
      step.status === 'committed' &&
      Array.isArray(step.results)
    ) {
      for (const r of step.results) {
        if (!isRecord(r)) continue;
        const toolName = typeof r.name === 'string' ? r.name : 'operation';
        const data = isRecord(r.data) ? r.data : {};
        receipts.push({
          tool: toolName,
          ok: Boolean(r.ok),
          entityKind: inferEntityKind(toolName),
          ...(typeof data.id === 'string' ? { id: data.id } : {}),
          ...(typeof data.key === 'string' ? { key: data.key } : {}),
          title:
            (typeof data.title === 'string' && data.title) ||
            (typeof step.summary === 'string' && step.summary) ||
            toolName,
          ...(typeof data.status === 'string' ? { status: data.status } : {}),
          ...(typeof data.priority === 'string'
            ? { priority: data.priority }
            : {}),
        });
      }
    } else if (
      step.kind === 'operational_write_receipt' &&
      Array.isArray(step.writes)
    ) {
      for (const cw of step.writes) {
        if (!isRecord(cw)) continue;
        const w = isRecord(cw.write) ? cw.write : {};
        const toolName = typeof w.name === 'string' ? w.name : 'operation';
        const wArgs = isRecord(w.args) ? w.args : {};
        receipts.push({
          tool: toolName,
          ok: true,
          entityKind: inferEntityKind(toolName),
          title:
            (typeof wArgs.title === 'string' && wArgs.title) ||
            'Saved draft report',
          status: 'DRAFT',
        });
      }
    }
  }
  if (receipts.length > 0) {
    uiBlocks.push({ kind: 'receipt_list', items: receipts.slice(0, 6) });
  }

  const encoder = new TextEncoder();
  const basePacket: ProjectedTurnPacket = {
    v: 1,
    type: 'javis.turn.final',
    turnId: input.turnId,
    scope: input.scope,
    speakerId: input.speakerId,
    speakerName: input.speakerName,
    output: input.output.slice(0, 3600),
    uiBlocks,
    citationMap,
    citations: Object.values(citationMap).map((c) => ({
      ref: c.ref,
      kind: c.kind,
      title: c.title,
    })),
    tsMs: input.tsMs ?? Date.now(),
  };

  if (
    encoder.encode(JSON.stringify(basePacket)).byteLength <= MAX_PROJECTED_BYTES
  ) {
    return basePacket;
  }

  // Graceful progressive compaction if payload approaches 12 KB
  for (const key of Object.keys(basePacket.citationMap)) {
    basePacket.citationMap[key] = {
      ...basePacket.citationMap[key],
      snippet: basePacket.citationMap[key].snippet.slice(0, 120),
    };
  }
  if (
    encoder.encode(JSON.stringify(basePacket)).byteLength <= MAX_PROJECTED_BYTES
  ) {
    return basePacket;
  }

  basePacket.uiBlocks = basePacket.uiBlocks.map((block) =>
    block.kind === 'task_list'
      ? {
          ...block,
          totalShown: Math.min(3, block.items.length),
          items: block.items.slice(0, 3),
        }
      : block,
  );
  basePacket.output = basePacket.output.slice(0, 2000);
  return basePacket;
}
