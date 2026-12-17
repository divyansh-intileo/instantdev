import { loadConfig, loadTokens, saveTokens } from "./auth.js";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export async function apiRequest<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; auth?: boolean; signal?: AbortSignal } = {}
): Promise<T> {
  const cfg = await loadConfig();
  const url = `${cfg.apiUrl.replace(/\/$/, "")}${path}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  let tokens = opts.auth !== false ? await loadTokens() : null;
  if (tokens) {
    headers.Authorization = `Bearer ${tokens.accessToken}`;
  }

  let res = await fetch(url, {
    method: opts.method ?? "GET",
    headers,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });

  if (res.status === 401 && tokens?.refreshToken) {
    const refRes = await fetch(`${cfg.apiUrl.replace(/\/$/, "")}/v1/auth/refresh`, {
      method: "POST",
      ...(opts.signal ? { signal: opts.signal } : {}),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: tokens.refreshToken }),
    });
    if (refRes.ok) {
      const refData = (await refRes.json()) as { accessToken: string; refreshToken: string };
      tokens = { ...tokens, accessToken: refData.accessToken, refreshToken: refData.refreshToken };
      await saveTokens(tokens);
      headers.Authorization = `Bearer ${tokens.accessToken}`;
      res = await fetch(url, {
        method: opts.method ?? "GET",
        headers,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    }
  }

  const data = (await res.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.error?.code ?? "API_ERROR",
      data.error?.message ?? `HTTP ${res.status}`
    );
  }
  return data as T;
}
