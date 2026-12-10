export function getCookie(name: string): string | null {
  const match = document.cookie
    .split("; ")
    .find((row) => row.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.split("=")[1] ?? "") : null;
}

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export async function apiFetch<T>(
  path: string,
  opts: { method?: string; body?: unknown } = {}
): Promise<T> {
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    const csrf = getCookie("csrf");
    if (csrf) headers["X-CSRF"] = csrf;
  }

  let res = await fetch(path, {
    method,
    headers,
    credentials: "include",
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });

  if (res.status === 401 && path !== "/v1/auth/refresh" && path !== "/v1/auth/login") {
    const csrf = getCookie("csrf");
    const ref = await fetch("/v1/auth/refresh", {
      method: "POST",
      credentials: "include",
      headers: csrf ? { "X-CSRF": csrf } : {},
    });
    if (ref.ok) {
      const nextCsrf = getCookie("csrf");
      if (nextCsrf) headers["X-CSRF"] = nextCsrf;
      res = await fetch(path, {
        method,
        headers,
        credentials: "include",
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    }
  }

  const data = (await res.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };
  if (!res.ok) {
    throw new ApiClientError(
      res.status,
      data.error?.code ?? "API_ERROR",
      data.error?.message ?? `Request failed (${res.status})`
    );
  }
  return data as T;
}
