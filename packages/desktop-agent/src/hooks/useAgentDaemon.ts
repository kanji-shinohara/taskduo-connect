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
    return daemonSlot.start(() => startAgentDaemon(
      client, workerName, invoke, undefined, () => setIncompatible(true),
    ));
  }, [isActive, serverUrl, apiKey, workerName]);

  return incompatible;
}
