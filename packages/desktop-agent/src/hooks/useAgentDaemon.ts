import { TaskDuoClient } from "@taskduo/sdk";
import { useEffect, useState } from "react";
import { createDaemonSlot, listenForShutdown, startAgentDaemon, type TauriInvoke } from "../lib/agentDaemon";
import { useAgentStore } from "../store/agentStore";

const daemonSlot = createDaemonSlot();

function getInvoke(): TauriInvoke | undefined {
  const tauri = (window as Window & { __TAURI_INTERNALS__?: { invoke?: TauriInvoke } })
    .__TAURI_INTERNALS__;
  return tauri?.invoke?.bind(tauri);
}

export function useAgentDaemon(): boolean {
  const { isActive, serverUrl, apiKey, workerName } = useAgentStore();
  const [incompatible, setIncompatible] = useState(false);

  useEffect(() => {
    const invoke = getInvoke();
    if (invoke) return listenForShutdown(window, daemonSlot, invoke);
  }, []);

  useEffect(() => {
    setIncompatible(false);
    if (!isActive || !serverUrl || !apiKey || !workerName) return;
    const invoke = getInvoke();
    if (!invoke) return;

    const client = new TaskDuoClient({ baseUrl: serverUrl, apiKey });
    let cancelled = false;
    let releaseDaemon: (() => void) | undefined;
    void invoke<{ max_concurrency?: number }>("get_initial_agent_config")
      .catch(() => undefined)
      .then((cfg) => {
        if (cancelled) return;
        releaseDaemon = daemonSlot.start(() => startAgentDaemon(
          client,
          workerName,
          invoke,
          undefined,
          () => setIncompatible(true),
          { maxConcurrency: cfg?.max_concurrency },
        ));
      });
    return () => {
      cancelled = true;
      releaseDaemon?.();
    };
  }, [isActive, serverUrl, apiKey, workerName]);

  return incompatible;
}
