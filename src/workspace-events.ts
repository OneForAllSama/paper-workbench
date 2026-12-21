import { apiUrl, isDemoWorkspace } from "./workspace-mode";

export type WorkspaceEvent = {
  type: "connected" | "change";
  revision: number;
  scopes?: string[];
  paperIds?: string[];
};

/** Subscribe to live server workspace mutations via SSE. Disabled in Demo mode. */
export function subscribeWorkspaceEvents(onEvent: (event: WorkspaceEvent) => void): () => void {
  if (isDemoWorkspace() || typeof EventSource === "undefined") return () => {};
  let disposed = false;
  let source: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1000;

  const connect = () => {
    if (disposed) return;
    try {
      source = new EventSource(apiUrl("/events"));
    } catch {
      return;
    }
    source.onopen = () => {
      retryDelay = 1000;
    };
    source.onmessage = (message) => {
      if (disposed) return;
      try {
        const parsed = JSON.parse(message.data) as WorkspaceEvent;
        if (parsed && (parsed.type === "connected" || parsed.type === "change")) {
          onEvent(parsed);
        }
      } catch {
        /* Ignore malformed event frames */
      }
    };
    source.onerror = () => {
      source?.close();
      source = null;
      if (disposed) return;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryDelay = Math.min(15000, retryDelay * 2);
        connect();
      }, retryDelay);
    };
  };

  connect();
  return () => {
    disposed = true;
    clearTimeout(retryTimer);
    source?.close();
    source = null;
  };
}
