import type {
  CommandDTO,
  CommandStatus,
  CommandType,
  ExecutionDTO,
  ExecutionDeviceResultDTO,
  ExecutionStatus,
  TargetType,
} from '../../../shared/types';
import type { SqlDriver, SqlParam } from '../db/driver';
import { parseJsonSafe } from './response';

export interface CommandRow {
  id: string;
  name: string;
  type: CommandType;
  schedule: string;
  content: string;
  target_type: TargetType;
  target_ids_json: string;
  timeout: number;
  shell: string;
  retry_policy_json: string | null;
  env_vars_json: string | null;
  status: CommandStatus;
  next_run_at: string | null;
  created_by: number;
  created_at: string;
  updated_at: string;
}

export interface ExecutionRow {
  id: string;
  command_id: string;
  status: ExecutionStatus;
  scheduled_for: string | null;
  started_at: string;
  completed_at: string | null;
  created_at: string;
}

interface ExecutionResultJoinedRow {
  id: string;
  execution_id: string;
  command_id: string;
  device_id: string;
  device_name: string | null;
  status: ExecutionStatus;
  exit_code: number;
  output: string | null;
  started_at: string | null;
  completed_at: string | null;
}

const VALID_COMMAND_TYPES = new Set<CommandType>(['immediate', 'once', 'cron']);

export function appendCommandTypeFilters(
  where: string[],
  params: SqlParam[],
  typeFilter?: string,
  excludeTypeFilter?: string,
): void {
  if (typeFilter) {
    const valid = [
      ...new Set(
        typeFilter
          .split(',')
          .map((t) => t.trim())
          .filter((t): t is CommandType => VALID_COMMAND_TYPES.has(t as CommandType)),
      ),
    ];
    if (valid.length === 1) {
      where.push('c.type = ?');
      params.push(valid[0]!);
    } else if (valid.length > 1) {
      where.push(`c.type IN (${valid.map(() => '?').join(', ')})`);
      params.push(...valid);
    } else {
      where.push('c.type = ?');
      params.push(typeFilter);
    }
  }

  if (excludeTypeFilter) {
    const exValid = [
      ...new Set(
        excludeTypeFilter
          .split(',')
          .map((t) => t.trim())
          .filter((t): t is CommandType => VALID_COMMAND_TYPES.has(t as CommandType)),
      ),
    ];
    if (exValid.length > 0) {
      where.push(`c.type NOT IN (${exValid.map(() => '?').join(', ')})`);
      params.push(...exValid);
    }
  }
}

export function toCommandDTO(row: CommandRow): CommandDTO {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    schedule: row.schedule || undefined,
    content: row.content,
    target_type: row.target_type,
    target_ids: parseJsonSafe<string[]>(row.target_ids_json, []),
    timeout: Number(row.timeout),
    shell: row.shell || undefined,
    status: row.status,
    next_run: row.next_run_at ?? null,
    created_by: Number(row.created_by),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function hydrateExecutions(
  driver: SqlDriver,
  executions: ExecutionRow[],
): Promise<ExecutionDTO[]> {
  if (executions.length === 0) return [];
  const execIds = executions.map((e) => e.id);
  const placeholders = execIds.map(() => '?').join(', ');
  const resultRows = await driver.all<ExecutionResultJoinedRow>(
    `SELECT er.id, er.execution_id, er.command_id, er.device_id, d.name AS device_name, er.status, er.exit_code, er.output, er.started_at, er.completed_at FROM execution_results er LEFT JOIN devices d ON d.id = er.device_id WHERE er.execution_id IN (${placeholders}) ORDER BY er.created_at ASC`,
    execIds,
  );

  const byExec = new Map<string, ExecutionDeviceResultDTO[]>();
  for (const r of resultRows) {
    const list = byExec.get(r.execution_id) ?? [];
    list.push({
      id: r.id,
      result_id: r.id,
      execution_id: r.execution_id,
      device_id: r.device_id,
      device_name: r.device_name ?? undefined,
      status: r.status,
      exit_code: Number(r.exit_code ?? 0),
      output: r.output ?? '',
      log_url: `/api/logs/download/${r.id}`,
      started_at: r.started_at ?? null,
      completed_at: r.completed_at ?? null,
    });
    byExec.set(r.execution_id, list);
  }

  return executions.map((e) => ({
    id: e.id,
    command_id: e.command_id,
    status: e.status,
    scheduled_for: e.scheduled_for ?? null,
    started_at: e.started_at,
    completed_at: e.completed_at ?? null,
    device_results: byExec.get(e.id) ?? [],
  }));
}
