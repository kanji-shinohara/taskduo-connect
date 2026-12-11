import { create } from "zustand";
import { persist } from "zustand/middleware";
import { type SupportedLanguage, detectDefaultLanguage } from "../lib/i18n";

interface AgentState {
  isActive: boolean;
  serverUrl: string;
  apiKey: string;
  workerName: string;
  language: SupportedLanguage;
  setActive: (active: boolean) => void;
  setConfig: (url: string, key: string, name: string) => void;
  setLanguage: (lang: SupportedLanguage) => void;
}

export const useAgentStore = create<AgentState>()(
  persist(
    (set) => ({
      isActive: true,
      serverUrl: "",
      apiKey: "",
      workerName: "",
      language: detectDefaultLanguage(),

      setActive: (active) => set({ isActive: active }),
      setConfig: (url, key, name) =>
        set({ serverUrl: url, apiKey: key, workerName: name }),
      setLanguage: (lang) => set({ language: lang }),
    }),
    {
      name: "taskduo-agent-storage",
    },
  ),
);
