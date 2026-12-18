import type {
  CommandDetailDTO,
  CreateCommandRequest,
  DeviceDTO,
  DeviceListResponse,
  ExecutionDeviceResultDTO,
  LogListResponse,
} from '../../shared/types';
import {
  pullFileBytes,
  pushFileBytes,
  type PullFileOptions,
  type PullFileResult,
  type PushFileOptions,
  type PushFileResult,
} from './file-transfer';

export interface ApiEnvelope<T = unknown> {
  code: number;
  message: string;
  data: T;
}

export interface CsliteClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface ListDevicesParams {
  status?: string;
  search?: string;
  group?: string;
  page?: number;
  per_page?: number;
}

export interface RunCommandParams {
  target_ids: string[];
  target_type?: 'devices' | 'groups';
  content: string;
  name?: string;
  timeout?: number;
  queue_timeout?: number;
  fail_if_offline?: boolean;
  shell?: string;
  env_vars?: Record<string, string>;
  wait?: boolean;
  wait_timeout_sec?: number;
  poll_interval_ms?: number;
}

export interface RunCommandResult {
  command_id: string;
  status: string;
  waited: boolean;
  timed_out_waiting: boolean;
  results: ExecutionDeviceResultDTO[];
}

export interface ListLogsParams {
  type?: 'command' | 'device' | 'user';
  device_id?: string;
  level?: string;
  page?: number;
  per_page?: number;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timeout', 'cancelled']);
const SERVER_WAIT_SLICE_MS = 15_000;
const RETRY_BACKOFFS_MS = [400, 1000];

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof CsliteApiError) return isRetryableStatus(err.statusCode);
  return err.name !== 'AbortError';
}

export class CsliteApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly apiCode?: number,
  ) {
    super(message);
    this.name = 'CsliteApiError';
  }
}

export class CsliteClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: CsliteClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey.trim();
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    if (!this.baseUrl) {
      throw new Error('CSLITE_URL is required');
    }
    if (!this.apiKey) {
      throw new Error('CSLITE_API_KEY is required');
    }
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    opts: { timeoutMs?: number; retry?: boolean } = {},
  ): Promise<T> {
    const method = (init.method ?? 'GET').toUpperCase();
    const allowRetry = opts.retry ?? (method === 'GET' || method === 'PUT');
    const maxAttempts = allowRetry ? RETRY_BACKOFFS_MS.length + 1 : 1;
    const effectiveTimeoutMs = Math.max(this.timeoutMs, opts.timeoutMs ?? this.timeoutMs);

    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
      try {
        const headers = new Headers(init.headers);
        headers.set('X-API-Key', this.apiKey);
        headers.set('Accept', 'application/json');
        if (init.body !== undefined && !headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }

        const res = await this.fetchFn(`${this.baseUrl}${path}`, {
          ...init,
          headers,
          signal: controller.signal,
        });

        const text = await res.text();
        let parsed: ApiEnvelope<T> | null = null;
        if (text) {
          try {
            parsed = JSON.parse(text) as ApiEnvelope<T>;
          } catch {
            throw new CsliteApiError(
              `Invalid JSON response (${res.status}): ${text.slice(0, 200)}`,
              res.status,
            );
          }
        }

        if (!res.ok || !parsed || parsed.code >= 40000) {
          const msg = parsed?.message || `HTTP ${res.status}`;
          throw new CsliteApiError(msg, res.status, parsed?.code);
        }
        return parsed.data;
      } catch (err) {
        lastErr = err;
        if (attempt + 1 < maxAttempts && isTransientNetworkError(err)) {
          await new Promise((r) => setTimeout(r, RETRY_BACKOFFS_MS[attempt]));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr;
  }

  async listDevices(params: ListDevicesParams = {}): Promise<DeviceListResponse> {
    const q = new URLSearchParams();
    if (params.status) q.set('status', params.status);
    if (params.search) q.set('search', params.search);
    if (params.group) q.set('group', params.group);
    if (params.page) q.set('page', String(params.page));
    if (params.per_page) q.set('per_page', String(params.per_page));
    const qs = q.toString();
    return this.request<DeviceListResponse>(`/api/devices${qs ? `?${qs}` : ''}`);
  }

  async getDevice(deviceId: string): Promise<DeviceDTO> {
    if (!deviceId.trim()) throw new Error('device_id is required');
    return this.request<DeviceDTO>(`/api/devices/${encodeURIComponent(deviceId.trim())}`);
  }

  async createCommand(
    req: CreateCommandRequest,
    waitMs?: number,
  ): Promise<{ id: string } & Partial<CommandDetailDTO>> {
    const w = waitMs && waitMs > 0 ? Math.floor(waitMs) : 0;
    const qs = w > 0 ? `?wait_ms=${w}` : '';
    return this.request<{ id: string } & Partial<CommandDetailDTO>>(
      `/api/commands${qs}`,
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
      { timeoutMs: w > 0 ? w + 15_000 : undefined, retry: false },
    );
  }

  async getCommand(commandId: string, waitMs?: number): Promise<CommandDetailDTO> {
    if (!commandId.trim()) throw new Error('command_id is required');
    const w = waitMs && waitMs > 0 ? Math.floor(waitMs) : 0;
    const qs = w > 0 ? `?wait_ms=${w}` : '';
    return this.request<CommandDetailDTO>(
      `/api/commands/${encodeURIComponent(commandId.trim())}${qs}`,
      {},
      { timeoutMs: w > 0 ? w + 15_000 : undefined },
    );
  }

  async updateCommandStatus(
    commandId: string,
    action: 'pause' | 'resume' | 'cancel',
  ): Promise<{ id: string; status: string }> {
    if (!commandId.trim()) throw new Error('command_id is required');
    return this.request<{ id: string; status: string }>(
      `/api/commands/${encodeURIComponent(commandId.trim())}`,
      {
        method: 'PUT',
        body: JSON.stringify({ action }),
      },
    );
  }

  async listLogs(params: ListLogsParams = {}): Promise<LogListResponse<unknown>> {
    const logType = params.type ?? 'device';
    const q = new URLSearchParams();
    if (params.device_id) q.set('device_id', params.device_id);
    if (params.level) q.set('level', params.level);
    if (params.page) q.set('page', String(params.page));
    if (params.per_page) q.set('per_page', String(params.per_page));
    const qs = q.toString();
    return this.request<LogListResponse<unknown>>(`/api/logs/${logType}${qs ? `?${qs}` : ''}`);
  }

  async runCommandAndWait(params: RunCommandParams): Promise<RunCommandResult> {
    const content = params.content?.trim() ? params.content : '';
    if (!content) throw new Error('content is required');
    if (!Array.isArray(params.target_ids) || params.target_ids.length === 0) {
      throw new Error('target_ids must be a non-empty array');
    }

    const timeout = params.timeout ?? 60;
    const shouldWait = params.wait !== false;
    const waitTimeoutMs = Math.max(
      1000,
      (params.wait_timeout_sec ?? Math.min(timeout + 10, 120)) * 1000,
    );
    const pollIntervalMs = Math.max(100, params.poll_interval_ms ?? 1000);
    const deadline = Date.now() + waitTimeoutMs;
    const autoName = `mcp: ${content.replace(/\s+/g, ' ').slice(0, 48)}`;
    const initialWaitMs = shouldWait ? Math.min(SERVER_WAIT_SLICE_MS, waitTimeoutMs) : 0;

    const created = await this.createCommand(
      {
        name: params.name?.trim() || autoName,
        type: 'immediate',
        content,
        target_type: params.target_type ?? 'devices',
        target_ids: params.target_ids,
        timeout,
        queue_timeout: params.queue_timeout,
        fail_if_offline: params.fail_if_offline ?? true,
        shell: params.shell,
        env_vars: params.env_vars,
      },
      initialWaitMs,
    );

    if (!shouldWait) {
      return {
        command_id: created.id,
        status: created.status ?? 'pending',
        waited: false,
        timed_out_waiting: false,
        results: created.execution_history?.[0]?.device_results ?? [],
      };
    }

    if (
      created.status &&
      TERMINAL_STATUSES.has(created.status) &&
      Array.isArray(created.execution_history)
    ) {
      return {
        command_id: created.id,
        status: created.status,
        waited: true,
        timed_out_waiting: false,
        results: created.execution_history[0]?.device_results ?? [],
      };
    }

    let detail: CommandDetailDTO =
      Array.isArray(created.execution_history) && created.status
        ? (created as CommandDetailDTO)
        : await this.getCommand(created.id, Math.min(SERVER_WAIT_SLICE_MS, Math.max(0, deadline - Date.now())));

    while (!TERMINAL_STATUSES.has(detail.status) && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const sliceMs = Math.min(SERVER_WAIT_SLICE_MS, remaining);
      const t0 = Date.now();
      detail = await this.getCommand(created.id, sliceMs);
      if (TERMINAL_STATUSES.has(detail.status)) break;
      // Guard against older servers that ignore ?wait_ms= and return immediately
      const elapsed = Date.now() - t0;
      if (elapsed < Math.min(pollIntervalMs, 500)) {
        const sleepMs = Math.min(pollIntervalMs, Math.max(50, deadline - Date.now()));
        if (sleepMs > 0) {
          await new Promise((r) => setTimeout(r, sleepMs));
        }
      }
    }

    const latestExec = detail.execution_history?.[0];
    return {
      command_id: created.id,
      status: detail.status,
      waited: true,
      timed_out_waiting: !TERMINAL_STATUSES.has(detail.status),
      results: latestExec?.device_results ?? [],
    };
  }

  async pushFile(opts: PushFileOptions): Promise<PushFileResult> {
    return pushFileBytes(this, opts);
  }

  async pullFile(opts: PullFileOptions): Promise<PullFileResult> {
    return pullFileBytes(this, opts);
  }
}
