import { useEffect, useState } from "react";

export interface TimelineEvent {
  id: string;
  seq: number;
  type: string;
  actor: { kind: string; id: string };
  payload: Record<string, unknown>;
  summary?: { text: string; why?: string };
  at: string;
}

export function useTaskLiveEvents(taskId: string | undefined, initialEvents: TimelineEvent[]) {
  const [events, setEvents] = useState<TimelineEvent[]>(initialEvents);

  useEffect(() => {
    setEvents(initialEvents);
  }, [initialEvents]);

  useEffect(() => {
    if (!taskId) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    const lastSeq = initialEvents.at(-1)?.seq ?? 0;

    ws.onopen = () => {
      ws.send(JSON.stringify({ op: "sub", channel: `task:${taskId}`, lastSeq }));
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data) as { op: string; event?: TimelineEvent };
        if (msg.op === "event" && msg.event) {
          const incoming = msg.event;
          setEvents((prev) =>
            prev.some((e) => e.seq === incoming.seq) ? prev : [...prev, incoming]
          );
        }
      } catch {
        // ignore
      }
    };

    return () => ws.close();
  }, [taskId]);

  return events;
}
