const API_BASE = import.meta.env.VITE_API_URL ?? "";

function readCookie(name: string) {
  return document.cookie
    .split("; ")
    .find((row) => row.startsWith(`${name}=`))
    ?.split("=")[1];
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  const csrf = readCookie("csrf");
  if (csrf) headers.set("X-CSRF", decodeURIComponent(csrf));
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");

  const request = () =>
    fetch(`${API_BASE}${path}`, { ...init, headers, credentials: "include" });

  let response = await request();
  if (response.status === 401 && path !== "/v1/auth/refresh" && path !== "/v1/auth/login") {
    const refreshed = await fetch(`${API_BASE}/v1/auth/refresh`, {
      method: "POST",
      credentials: "include",
      headers,
    });
    if (refreshed.ok) {
      const nextCsrf = readCookie("csrf");
      if (nextCsrf) headers.set("X-CSRF", decodeURIComponent(nextCsrf));
      response = await request();
    }
  }
  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    throw new Error(errBody.error?.message ?? `Request unavailable (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function connectTaskEvents(
  taskId: string,
  lastSeq: number,
  onMessage: (value: unknown) => void
) {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}/ws`);
  socket.onopen = () => {
    socket.send(JSON.stringify({ op: "sub", channel: `task:${taskId}`, lastSeq }));
  };
  socket.onmessage = (event) => {
    try {
      onMessage(JSON.parse(event.data));
    } catch {
      onMessage(event.data);
    }
  };
  return socket;
}
