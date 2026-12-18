import type { CommandDetailDTO, RetryPolicy } from '../../../shared/types';
import type { AppConfig } from '../config';
import type { SqlDriver } from '../db/driver';
import {
  hydrateExecutions,
  toCommandDTO,
  type CommandRow,
  type ExecutionRow,
} from './command-helpers';
import { reapTimedOutExecutions } from './reconcile';
import { parseJsonSafe } from './response';
import { waitForCommandWake } from './wait-hub';

const TERMINAL_COMMAND_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function isTerminalCommandStatus(status: string): boolean {
  return TERMINAL_COMMAND_STATUSES.has(status);
}

export async function loadCommandDetail(
  driver: SqlDriver,
  row: CommandRow,
): Promise<CommandDetailDTO> {
  const execRows = await driver.all<ExecutionRow>(
    'SELECT * FROM executions WHERE command_id = ? ORDER BY created_at DESC LIMIT 50',
    [row.id],
  );
  const executionHistory = await hydrateExecutions(driver, execRows);

  return {
    ...toCommandDTO(row),
    schedule: row.schedule || '',
    content: row.content,
    target_type: row.target_type,
    target_ids: parseJsonSafe<string[]>(row.target_ids_json, []),
    timeout: Number(row.timeout),
    retry_policy: parseJsonSafe<RetryPolicy | null>(row.retry_policy_json, null),
    env_vars: parseJsonSafe<Record<string, string> | null>(row.env_vars_json, null),
    execution_history: executionHistory,
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Waits up to `waitMs` for a command to reach a terminal status.
 * On Node single-process runtime, uses event wakeups (<5ms latency, zero busy polling).
 * On stateless runtimes (Cloudflare Workers / SCF), polls DB with bounded adaptive backoff.
 */
export async function waitForCommandRow(
  driver: SqlDriver,
  config: AppConfig,
  commandId: string,
  initialRow: CommandRow,
  waitMs: number,
  signal?: AbortSignal,
): Promise<CommandRow> {
  let row = initialRow;
  if (waitMs <= 0 || isTerminalCommandStatus(row.status) || signal?.aborted) {
    return row;
  }

  const deadline = Date.now() + waitMs;
  let backoffMs = 250;

  while (!isTerminalCommandStatus(row.status) && !signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    if (config.runtime === 'node') {
      await waitForCommandWake(commandId, Math.min(remaining, 1000), signal);
    } else {
      await sleepAbortable(Math.min(remaining, backoffMs), signal);
      backoffMs = Math.min(backoffMs + 200, 1000);
    }

    if (signal?.aborted) break;
    await reapTimedOutExecutions(driver, new Date().toISOString());
    const nextRow = await driver.get<CommandRow>(
      'SELECT * FROM commands WHERE id = ? LIMIT 1',
      [commandId],
    );
    if (!nextRow) break;
    row = nextRow;
  }

  return row;
}
