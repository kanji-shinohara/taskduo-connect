import { useState, useEffect, useCallback } from "react";
import { useAgentStore } from "./store/agentStore";
import { useAgentDaemon } from "./hooks/useAgentDaemon";
import {
  Bot,
  Server,
  Key,
  User,
  Play,
  Square,
  CheckCircle2,
  AlertCircle,
  Save,
  Globe,
  Terminal,
  Zap,
} from "lucide-react";
import {
  getTranslation,
  LANGUAGE_OPTIONS,
  type SupportedLanguage,
} from "./lib/i18n";

async function invokeTauri<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: {
      invoke: (cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  };
  if (w.__TAURI_INTERNALS__?.invoke) {
    return w.__TAURI_INTERNALS__.invoke(cmd, args);
  }
  throw new Error("Tauri IPC not available");
}

interface InitialAgentConfig {
  serverUrl: string;
  apiKey: string;
  workerName: string;
}

export interface AuthStatusItem {
  installed?: boolean;
  authenticated: boolean;
  needs_login: boolean;
  connected?: boolean;
  online?: boolean;
  url?: string;
  worker_name?: string;
  detail: string;
}

export interface AllAuthStatuses {
  server: AuthStatusItem;
  agy: AuthStatusItem;
  claude: AuthStatusItem;
  codex: AuthStatusItem;
  kiro: AuthStatusItem;
}

const CLI_AGENTS = [
  { id: "agy" as const, label: "Antigravity (agy)" },
  { id: "claude" as const, label: "Claude Code" },
  { id: "codex" as const, label: "Codex CLI" },
  { id: "kiro" as const, label: "Kiro CLI" },
] as const;

function App() {
  const {
    isActive,
    serverUrl,
    apiKey,
    workerName,
    language,
    setActive,
    setConfig,
    setLanguage,
  } = useAgentStore();

  const t = getTranslation(language);

  const [localUrl, setLocalUrl] = useState(serverUrl);
  const [localKey, setLocalKey] = useState(apiKey);
  const [localName, setLocalName] = useState(workerName);
  const [authStatuses, setAuthStatuses] = useState<AllAuthStatuses | null>(null);
  const [isSaved, setIsSaved] = useState(false);
  const [statusNotice, setStatusNotice] = useState("");
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [activeCliLogin, setActiveCliLogin] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState("");

  const refreshAuthStatuses = useCallback(async () => {
    try {
      const st = await invokeTauri<AllAuthStatuses>("get_auth_statuses");
      if (st) {
        setAuthStatuses(st);
        const resolvedUrl = st.server?.url?.trim();
        const resolvedName = st.server?.worker_name?.trim();
        if (resolvedUrl && resolvedUrl !== serverUrl) {
          setConfig(
            resolvedUrl,
            apiKey,
            resolvedName || workerName || "local-agent",
          );
        }
      }
    } catch {
      // Ignore preview errors
    }
  }, [apiKey, serverUrl, setConfig, workerName]);

  // Background polling daemon
  const incompatibleServer = useAgentDaemon();
  const visibleError = errorMessage || (incompatibleServer
    ? language === "ja"
      ? "デスクトップエージェントにはワーカープロトコル v2 対応の TaskDuo サーバーが必要です。"
      : "Desktop Agent requires a TaskDuo server with worker protocol v2 support."
    : "");

  // Periodic auth status check
  useEffect(() => {
    void refreshAuthStatuses();
    const interval = setInterval(() => {
      void refreshAuthStatuses();
    }, 6000);
    return () => clearInterval(interval);
  }, [refreshAuthStatuses]);

  const persistAllConfig = useCallback(
    async (url: string, key: string, name: string) => {
      setConfig(url, key, name);
      setLocalUrl(url);
      setLocalKey(key);
      setLocalName(name);
      try {
        await invokeTauri("save_agent_config", {
          serverUrl: url,
          apiKey: key,
          workerName: name,
        });
      } catch {
        // Ignore persistence errors in non-Tauri preview
      }
    },
    [setConfig],
  );

  /**
   * 1-Click Quick Login against TaskDuo Server (/api/auth/quick-login -> /api/apikeys),
   * falling back to browser /cli-login if quick-login is disabled.
   */
  const performOneClickServerLogin = useCallback(
    async (targetUrl?: string, targetName?: string, silent = false) => {
      const effectiveUrl = (
        targetUrl ||
        localUrl ||
        serverUrl ||
        "http://localhost:43000"
      ).trim();
      const effectiveName = (
        targetName ||
        localName ||
        workerName ||
        "local-agent"
      ).trim();

      if (!effectiveUrl) {
        if (!silent) setErrorMessage(t.errEnterUrl);
        return;
      }

      if (!silent) {
        setErrorMessage("");
        setStatusNotice("");
      }
      setIsLoggingIn(true);

      try {
        const newApiKey: string = await invokeTauri<string>(
          "login_server_one_click",
          {
            apiUrl: effectiveUrl,
            workerName: effectiveName,
            silent,
          },
        );
        await persistAllConfig(effectiveUrl, newApiKey, effectiveName);
        setStatusNotice(t.msgOneClickLoginSuccess);
        setIsSaved(true);
        setTimeout(() => {
          setIsSaved(false);
          setStatusNotice("");
        }, 3500);
      } catch (err: any) {
        if (!silent) {
          setErrorMessage(`${t.errLoginFailed}: ${err?.message || err}`);
        }
      } finally {
        setIsLoggingIn(false);
      }
    },
    [
      localUrl,
      serverUrl,
      localName,
      workerName,
      t,
      persistAllConfig,
    ],
  );

  // Discover initial configuration from LaunchAgent / ~/.taskduo/agent_config.json on startup
  useEffect(() => {
    invokeTauri<InitialAgentConfig>("get_initial_agent_config")
      .then((initial) => {
        const nextUrl =
          initial.serverUrl?.trim() ||
          serverUrl?.trim() ||
          "http://localhost:43000";
        const nextName =
          initial.workerName?.trim() ||
          (workerName &&
          workerName.trim() &&
          !workerName.startsWith("Local-Agent-")
            ? workerName
            : "local-agent");
        const nextKey =
          initial.apiKey?.trim() || apiKey?.trim() || "";

        setConfig(nextUrl, nextKey, nextName);
        setLocalUrl(nextUrl);
        setLocalKey(nextKey);
        setLocalName(nextName);
        if (nextKey) {
          setActive(true);
        }

        // If still unauthenticated on startup, try silent quick-login once
        if (!nextKey && nextUrl) {
          void performOneClickServerLogin(nextUrl, nextName, true);
        }
      })
      .catch(() => {
        if (!serverUrl) {
          setLocalUrl("http://localhost:43000");
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setLocalUrl(serverUrl);
    setLocalKey(apiKey);
    setLocalName(workerName);
  }, [serverUrl, apiKey, workerName]);

  // Listen for native menu bar tray "One-Click Login" event and config reload event
  useEffect(() => {
    const handler = () => {
      void performOneClickServerLogin();
    };
    const reloadHandler = () => {
      invokeTauri<InitialAgentConfig>("get_initial_agent_config")
        .then((cfg) => {
          if (cfg.apiKey) {
            setConfig(cfg.serverUrl, cfg.apiKey, cfg.workerName);
            setLocalUrl(cfg.serverUrl);
            setLocalKey(cfg.apiKey);
            setLocalName(cfg.workerName);
            setStatusNotice(t.msgOneClickLoginSuccess);
            setTimeout(() => setStatusNotice(""), 3500);
          }
        })
        .catch(() => {});
    };
    window.addEventListener("taskduo-agent:one-click-login", handler);
    window.addEventListener("taskduo-agent:config-reloaded", reloadHandler);
    return () => {
      window.removeEventListener("taskduo-agent:one-click-login", handler);
      window.removeEventListener("taskduo-agent:config-reloaded", reloadHandler);
    };
  }, [performOneClickServerLogin, setConfig, t.msgOneClickLoginSuccess]);

  const handleSave = async () => {
    await persistAllConfig(localUrl, localKey, localName);
    setIsSaved(true);
    setErrorMessage("");
    setTimeout(() => setIsSaved(false), 2000);
  };

  const handleCliOneClickLogin = async (agentId: string, label: string) => {
    setErrorMessage("");
    setActiveCliLogin(agentId);
    try {
      await invokeTauri("login_cli_agent", { agent: agentId });
      setStatusNotice(`${label} ${t.msgCliLoginStarted}`);
      setTimeout(() => setStatusNotice(""), 4000);
    } catch (err: any) {
      setErrorMessage(`${t.errLoginFailed}: ${err?.message || err}`);
    } finally {
      setTimeout(() => setActiveCliLogin(null), 1000);
    }
  };

  const handleToggleWorker = () => {
    setErrorMessage("");
    if (!isActive && (!serverUrl || !apiKey)) {
      setErrorMessage(t.errConfigureFirst);
      return;
    }
    setActive(!isActive);
  };

  return (
    <div className="h-screen w-full bg-zinc-950 text-zinc-100 p-5 flex flex-col justify-between overflow-y-auto select-none font-sans">
      {/* Top Header */}
      <div className="flex items-center justify-between pb-3.5 border-b border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0">
            <Bot className="w-5 h-5 text-blue-400" />
          </div>
          <div>
            <h1 className="text-base font-bold tracking-tight text-zinc-100 leading-tight">
              {t.appTitle}
            </h1>
            <p className="text-[11px] text-zinc-400">{t.appSubtitle}</p>
          </div>
        </div>

        {/* Right Header: Language Selector & Status Badge */}
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1 text-xs">
            <Globe className="w-3.5 h-3.5 text-zinc-400" />
            <select
              value={language}
              onChange={(e) =>
                setLanguage(e.target.value as SupportedLanguage)
              }
              aria-label={t.language}
              className="bg-transparent text-xs font-medium text-zinc-300 focus:outline-none cursor-pointer"
            >
              {LANGUAGE_OPTIONS.map((opt) => (
                <option
                  key={opt.code}
                  value={opt.code}
                  className="bg-zinc-900 text-zinc-100"
                >
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {(() => {
            const isServerAuthed = Boolean(
              localKey && !authStatuses?.server?.needs_login,
            );
            const isServerOnline =
              isServerAuthed &&
              authStatuses?.server?.connected !== false &&
              authStatuses?.server?.online !== false;
            const isRunningOnline = isActive && isServerOnline && !incompatibleServer;
            return (
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold shrink-0 border ${
                  isRunningOnline
                    ? "bg-emerald-950/60 text-emerald-300 border-emerald-800/60"
                    : isActive && isServerAuthed && !isServerOnline
                      ? "bg-amber-950/60 text-amber-300 border-amber-800/60"
                      : "bg-zinc-900 text-zinc-400 border-zinc-800"
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    isRunningOnline
                      ? "bg-emerald-400 animate-pulse"
                      : isActive && isServerAuthed && !isServerOnline
                        ? "bg-amber-400"
                        : "bg-zinc-500"
                  }`}
                />
                {isRunningOnline
                  ? t.statusRunning
                  : isActive && isServerAuthed && !isServerOnline
                    ? language === "ja"
                      ? "オフライン (未接続)"
                      : "Offline"
                    : t.statusStopped}
              </span>
            );
          })()}
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 py-3.5 flex flex-col justify-center gap-3">
        {/* Error or Success Alert */}
        {visibleError ? (
          <div className="p-2.5 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="leading-tight">{visibleError}</span>
          </div>
        ) : statusNotice || isSaved ? (
          <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span className="leading-tight">
              {statusNotice || t.msgConfigSaved}
            </span>
          </div>
        ) : null}

        {/* AI CLI Login Status & One-Click Auth Card */}
        <div className="p-3.5 bg-zinc-900/90 border border-zinc-800 rounded-xl space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400 shrink-0">
                <Terminal className="w-3.5 h-3.5" />
              </div>
              <div>
                <div className="text-xs font-semibold text-zinc-100">
                  {t.cliAuthTitle}
                </div>
                <div className="text-[11px] text-zinc-400">
                  {t.cliAuthDesc}
                </div>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {CLI_AGENTS.map((cli) => {
              const isStarting = activeCliLogin === cli.id;
              const cliStatus = authStatuses ? authStatuses[cli.id] : null;
              const needsLogin = Boolean(cliStatus?.needs_login);
              const isInstalled = cliStatus?.installed !== false;

              return (
                <div
                  key={cli.id}
                  data-testid={`cli-auth-item-${cli.id}`}
                  className={`p-2.5 rounded-lg border flex flex-col justify-between gap-2 transition-all ${
                    needsLogin
                      ? "bg-amber-950/20 border-amber-600/40 text-amber-200"
                      : "bg-zinc-950/60 border-zinc-800 text-zinc-300"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-semibold text-xs truncate">
                      {cli.label}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider shrink-0 ${
                        !isInstalled
                          ? "bg-zinc-800 text-zinc-400"
                          : needsLogin
                            ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                            : "bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
                      }`}
                    >
                      {!isInstalled
                        ? "未検出"
                        : needsLogin
                          ? "⚠️ 要ログイン"
                          : "✓ ログイン済み"}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleCliOneClickLogin(cli.id, cli.label)}
                    disabled={isStarting || !needsLogin || !isInstalled}
                    data-testid={`cli-one-click-login-${cli.id}`}
                    className={`w-full h-7 px-2 rounded text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-all ${
                      needsLogin && isInstalled
                        ? "bg-amber-600 hover:bg-amber-500 text-white shadow-xs cursor-pointer active:scale-95"
                        : "bg-zinc-800/60 text-zinc-500 cursor-not-allowed border border-zinc-800/80"
                    }`}
                  >
                    {isStarting ? (
                      <span>起動中...</span>
                    ) : needsLogin ? (
                      <>
                        <Zap className="w-3 h-3 text-amber-200" />
                        <span>ログインする</span>
                      </>
                    ) : (
                      <span>ログイン不要</span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* TaskDuo Server One-Click Authentication Card */}
        {(() => {
          const isServerAuthed = Boolean(
            localKey && !authStatuses?.server?.needs_login,
          );
          const isServerOnline =
            isServerAuthed &&
            authStatuses?.server?.connected !== false &&
            authStatuses?.server?.online !== false;
          const isServerOffline = isServerAuthed && !isServerOnline;
          const handleReconnectServer = async () => {
            const effectiveUrl = (localUrl || serverUrl || "").trim().replace(/\/+$/, "");
            const effectiveName = (localName || workerName || "local-agent").trim();
            if (!effectiveUrl || !localKey) {
              await performOneClickServerLogin();
              return;
            }
            setIsLoggingIn(true);
            setErrorMessage("");
            try {
              await persistAllConfig(effectiveUrl, localKey, effectiveName);
              setActive(true);
              const res = await fetch(`${effectiveUrl}/api/workers/heartbeat`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "x-api-key": localKey,
                },
                body: JSON.stringify({
                  name: effectiveName,
                  status: "idle",
                }),
              });
              if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
              }
              await refreshAuthStatuses();
              setStatusNotice(
                language === "ja"
                  ? "サーバーへの再接続（ハートビート送信）に成功しました！"
                  : "Reconnected to TaskDuo server!",
              );
              setTimeout(() => setStatusNotice(""), 3500);
            } catch {
              await performOneClickServerLogin(effectiveUrl, effectiveName, false);
              await refreshAuthStatuses();
            } finally {
              setIsLoggingIn(false);
            }
          };

          return (
            <div className="p-3.5 bg-zinc-900/90 border border-zinc-800 rounded-xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 border ${
                    isServerOnline
                      ? "bg-emerald-950/40 border-emerald-800/50 text-emerald-400"
                      : "bg-amber-950/40 border-amber-800/50 text-amber-400"
                  }`}
                >
                  <Key className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <div className="text-xs font-semibold text-zinc-100 truncate">
                      {t.authTitle}
                    </div>
                    <span
                      className={`inline-flex items-center px-1.5 py-0.2 rounded text-[9px] font-bold ${
                        isServerOnline
                          ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
                          : "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                      }`}
                    >
                      {isServerOnline
                        ? language === "ja"
                          ? "✓ 接続済み (オンライン)"
                          : "✓ Connected"
                        : isServerOffline
                          ? language === "ja"
                            ? "⚠️ オフライン (未接続)"
                            : "⚠️ Offline"
                          : "⚠️ 要ログイン"}
                    </span>
                  </div>
                  <div className="text-[11px] text-zinc-400 truncate">
                    {authStatuses?.server?.detail ||
                      (isServerOnline
                        ? t.authDescAuthed
                        : t.authDescUnauthed)}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() =>
                  void (isServerOffline
                    ? handleReconnectServer()
                    : performOneClickServerLogin())
                }
                disabled={isLoggingIn || isServerOnline}
                data-testid="server-one-click-login-btn"
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all shrink-0 whitespace-nowrap border ${
                  isServerOnline
                    ? "bg-zinc-800/60 text-zinc-500 border-zinc-800 cursor-not-allowed"
                    : "bg-blue-600 hover:bg-blue-500 text-white border-blue-500 cursor-pointer active:scale-95"
                }`}
              >
                {isServerOnline ? (
                  <span>{language === "ja" ? "接続済み" : "Connected"}</span>
                ) : (
                  <>
                    <Zap className="w-3.5 h-3.5" />
                    <span>
                      {isLoggingIn
                        ? t.btnWaiting
                        : isServerOffline
                          ? language === "ja"
                            ? "再接続"
                            : "Reconnect"
                          : t.btnOneClickLogin}
                    </span>
                  </>
                )}
              </button>
            </div>
          );
        })()}

        {/* Server URL & Agent Name Inputs */}
        <div className="grid grid-cols-1 gap-2.5">
          <div className="space-y-1">
            <div className="flex items-center justify-between ml-1 mr-1">
              <label className="text-xs font-medium text-zinc-300 flex items-center gap-1.5">
                <Server className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                <span>{t.serverUrlLabel}</span>
              </label>
              <span className="text-[10px] text-zinc-500 font-mono">
                http://host:43000
              </span>
            </div>
            <input
              type="text"
              placeholder={t.serverUrlPlaceholder}
              value={localUrl}
              onChange={(e) => setLocalUrl(e.target.value)}
              className="w-full h-9 px-3 text-xs font-mono bg-zinc-900 border border-zinc-800 rounded-xl text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-blue-500 transition-all"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-zinc-300 flex items-center gap-1.5 ml-1">
              <User className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              <span>{t.workerNameLabel}</span>
            </label>
            <input
              type="text"
              placeholder="My-MacBook-Pro"
              value={localName}
              onChange={(e) => setLocalName(e.target.value)}
              className="w-full h-9 px-3 text-xs bg-zinc-900 border border-zinc-800 rounded-xl text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-blue-500 transition-all"
            />
          </div>
        </div>
      </div>

      {/* Footer / Action Controls */}
      <div className="pt-3 border-t border-zinc-800 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => void handleSave()}
          className="h-9 px-4 bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-800 rounded-xl text-xs font-semibold flex items-center gap-2 transition-all active:scale-95 shrink-0 cursor-pointer whitespace-nowrap"
        >
          <Save className="w-3.5 h-3.5" />
          <span>{isSaved ? t.savedSuccess : t.btnSave}</span>
        </button>

        <button
          type="button"
          onClick={handleToggleWorker}
          className={`h-9 px-5 rounded-xl font-bold text-xs text-white border transition-all active:scale-95 flex items-center gap-2 shrink-0 cursor-pointer whitespace-nowrap ${
            isActive
              ? "bg-rose-600 hover:bg-rose-500 border-rose-500"
              : "bg-emerald-600 hover:bg-emerald-500 border-emerald-500"
          }`}
        >
          {isActive ? (
            <>
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>{t.btnStopAgent}</span>
            </>
          ) : (
            <>
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{t.btnStartAgent}</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}

export default App;
