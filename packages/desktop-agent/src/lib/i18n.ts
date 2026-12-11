export type SupportedLanguage = "ja" | "en" | "zh" | "ko" | "fr";

export interface TranslationDictionary {
  appTitle: string;
  appSubtitle: string;
  statusRunning: string;
  statusStopped: string;
  serverUrlLabel: string;
  serverUrlPlaceholder: string;
  workerNameLabel: string;
  authTitle: string;
  authDescAuthed: string;
  authDescUnauthed: string;
  btnLogin: string;
  btnOneClickLogin: string;
  btnReauth: string;
  btnWaiting: string;
  btnSave: string;
  savedSuccess: string;
  msgConfigSaved: string;
  btnStartAgent: string;
  btnStopAgent: string;
  errEnterUrl: string;
  errLoginFailed: string;
  errConfigureFirst: string;
  language: string;
  cliAuthTitle: string;
  cliAuthDesc: string;
  msgCliLoginStarted: string;
  msgOneClickLoginSuccess: string;
}

export const translations: Record<SupportedLanguage, TranslationDictionary> = {
  ja: {
    appTitle: "TaskDuo Agent",
    appSubtitle: "ローカル AI 実行ワーカー",
    statusRunning: "稼働中",
    statusStopped: "停止中",
    serverUrlLabel: "サーバー URL (Tailscale MagicDNS / IP)",
    serverUrlPlaceholder: "http://localhost:43000 または https://app.taskduo.com",
    workerNameLabel: "エージェント識別名",
    authTitle: "TaskDuo サーバー認証",
    authDescAuthed: "認証済み (API Key 取得完了)",
    authDescUnauthed: "未認証です。ワンクリックでログインできます",
    btnLogin: "ブラウザでログイン",
    btnOneClickLogin: "ワンクリックログイン",
    btnReauth: "ワンクリック再認証",
    btnWaiting: "認証中...",
    btnSave: "設定を保存",
    savedSuccess: "保存完了",
    msgConfigSaved: "設定を正常に保存しました！",
    btnStartAgent: "エージェント起動",
    btnStopAgent: "エージェント停止",
    errEnterUrl: "サーバー URL を最初に入力してください",
    errLoginFailed: "ログインに失敗しました",
    errConfigureFirst: "サーバー URL と API キーを設定・保存してください",
    language: "言語",
    cliAuthTitle: "AI CLI ワンクリックログイン (再認証)",
    cliAuthDesc: "セッション切れ通知が出た CLI をワンクリックで認証・ブラウザ起動します",
    msgCliLoginStarted: "のログイン処理を起動しました（ブラウザが開いたら認証を完了してください）",
    msgOneClickLoginSuccess: "ワンクリックログインに成功し、APIキーを保存しました！",
  },
  en: {
    appTitle: "TaskDuo Agent",
    appSubtitle: "Local AI Execution Worker",
    statusRunning: "Running",
    statusStopped: "Stopped",
    serverUrlLabel: "Server URL (Tailscale MagicDNS / IP)",
    serverUrlPlaceholder: "http://localhost:43000 or https://app.taskduo.com",
    workerNameLabel: "Agent Identifier Name",
    authTitle: "TaskDuo Server Auth",
    authDescAuthed: "Authenticated (API Key active)",
    authDescUnauthed: "Not authenticated. Click to log in with one click",
    btnLogin: "Log in via Browser",
    btnOneClickLogin: "One-Click Login",
    btnReauth: "One-Click Re-auth",
    btnWaiting: "Logging in...",
    btnSave: "Save Settings",
    savedSuccess: "Saved!",
    msgConfigSaved: "Settings successfully saved!",
    btnStartAgent: "Start Agent",
    btnStopAgent: "Stop Agent",
    errEnterUrl: "Please enter the server URL first",
    errLoginFailed: "Login failed",
    errConfigureFirst: "Please configure and save the server URL and API key first",
    language: "Language",
    cliAuthTitle: "AI CLI One-Click Login",
    cliAuthDesc: "Authenticate or refresh AI CLI sessions with a single click",
    msgCliLoginStarted: "login started (complete authentication if browser opens)",
    msgOneClickLoginSuccess: "One-click login succeeded and API key saved!",
  },
  zh: {
    appTitle: "TaskDuo Agent",
    appSubtitle: "本地 AI 执行 Worker",
    statusRunning: "运行中",
    statusStopped: "已停止",
    serverUrlLabel: "服务器 URL (Tailscale MagicDNS / IP)",
    serverUrlPlaceholder: "http://localhost:43000 或 https://app.taskduo.com",
    workerNameLabel: "Agent 标识名称",
    authTitle: "TaskDuo 服务器认证",
    authDescAuthed: "已认证 (API Key 获取成功)",
    authDescUnauthed: "未认证。请点击一键登录",
    btnLogin: "通过浏览器登录",
    btnOneClickLogin: "一键登录",
    btnReauth: "一键重新认证",
    btnWaiting: "登录中...",
    btnSave: "保存设置",
    savedSuccess: "已保存",
    msgConfigSaved: "设置已成功保存！",
    btnStartAgent: "启动 Agent",
    btnStopAgent: "停止 Agent",
    errEnterUrl: "请先输入服务器 URL",
    errLoginFailed: "登录失败",
    errConfigureFirst: "请先配置并保存服务器 URL 和 API Key",
    language: "语言",
    cliAuthTitle: "AI CLI 一键登录",
    cliAuthDesc: "当提示需要重新登录时，点击即可一键启动对应 CLI 认证",
    msgCliLoginStarted: "登录已启动（如打开浏览器请完成认证）",
    msgOneClickLoginSuccess: "一键登录成功并已保存 API Key！",
  },
  ko: {
    appTitle: "TaskDuo Agent",
    appSubtitle: "로컬 AI 실행 워커",
    statusRunning: "실행 중",
    statusStopped: "중지됨",
    serverUrlLabel: "서버 URL (Tailscale MagicDNS / IP)",
    serverUrlPlaceholder: "http://localhost:43000 또는 https://app.taskduo.com",
    workerNameLabel: "에이전트 식별자 이름",
    authTitle: "TaskDuo 서버 인증",
    authDescAuthed: "인증 완료 (API 키 활성화됨)",
    authDescUnauthed: "인증되지 않았습니다. 원클릭으로 로그인하세요",
    btnLogin: "브라우저로 로그인",
    btnOneClickLogin: "원클릭 로그인",
    btnReauth: "원클릭 재인증",
    btnWaiting: "로그인 중...",
    btnSave: "설정 저장",
    savedSuccess: "저장 완료",
    msgConfigSaved: "설정이 성공적으로 저장되었습니다!",
    btnStartAgent: "에이전트 시작",
    btnStopAgent: "에이전트 중지",
    errEnterUrl: "먼저 서버 URL을 입력해주세요",
    errLoginFailed: "로그인에 실패했습니다",
    errConfigureFirst: "먼저 서버 URL과 API 키를 설정하고 저장해주세요",
    language: "언어",
    cliAuthTitle: "AI CLI 원클릭 로그인",
    cliAuthDesc: "세션 만료 알림 발생 시 원클릭으로 각 AI CLI를 재인증합니다",
    msgCliLoginStarted: "로그인이 시작되었습니다 (브라우저가 열리면 인증을 완료하세요)",
    msgOneClickLoginSuccess: "원클릭 로그인 성공 및 API 키가 저장되었습니다!",
  },
  fr: {
    appTitle: "TaskDuo Agent",
    appSubtitle: "Agent d'exécution IA local",
    statusRunning: "En cours",
    statusStopped: "Arrêté",
    serverUrlLabel: "URL du serveur (Tailscale MagicDNS / IP)",
    serverUrlPlaceholder: "http://localhost:43000 ou https://app.taskduo.com",
    workerNameLabel: "Nom d'identifiant de l'agent",
    authTitle: "Authentification Serveur TaskDuo",
    authDescAuthed: "Authentifié (Clé API active)",
    authDescUnauthed: "Non authentifié. Connectez-vous en un clic",
    btnLogin: "Se connecter via le navigateur",
    btnOneClickLogin: "Connexion en un clic",
    btnReauth: "Réauthentification en un clic",
    btnWaiting: "Connexion...",
    btnSave: "Enregistrer",
    savedSuccess: "Enregistré !",
    msgConfigSaved: "Paramètres enregistrés avec succès !",
    btnStartAgent: "Démarrer l'agent",
    btnStopAgent: "Arrêter l'agent",
    errEnterUrl: "Veuillez d'abord saisir l'URL du serveur",
    errLoginFailed: "Échec de la connexion",
    errConfigureFirst: "Veuillez d'abord configurer et enregistrer l'URL du serveur et la clé API",
    language: "Langue",
    cliAuthTitle: "Connexion IA CLI en un clic",
    cliAuthDesc: "Authentifiez vos outils CLI IA en un seul clic",
    msgCliLoginStarted: "connexion démarrée (complétez l'authentification dans le navigateur)",
    msgOneClickLoginSuccess: "Connexion en un clic réussie et clé API enregistrée !",
  },
};

export const LANGUAGE_OPTIONS: { code: SupportedLanguage; label: string }[] = [
  { code: "ja", label: "日本語" },
  { code: "en", label: "English" },
  { code: "zh", label: "简体中文" },
  { code: "ko", label: "한국어" },
  { code: "fr", label: "Français" },
];

export function detectDefaultLanguage(): SupportedLanguage {
  if (typeof window === "undefined") return "ja";
  const navLang = (navigator.language || "").toLowerCase();
  if (navLang.startsWith("ja")) return "ja";
  if (navLang.startsWith("zh")) return "zh";
  if (navLang.startsWith("ko")) return "ko";
  if (navLang.startsWith("fr")) return "fr";
  return "en";
}

export function getTranslation(lang: SupportedLanguage): TranslationDictionary {
  return translations[lang] || translations.ja;
}
