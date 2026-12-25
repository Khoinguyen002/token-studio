import type {
  CreateWakeRelayResult,
  FleetHubInfo,
  FleetJoinTokenResult,
  NodePowerAction,
  RemoteDirEntry,
  RemoteNodeSummary,
  WakeRelaySummary,
} from "@studio/protocol";
import {
  ArrowUpCircle,
  Cable,
  Check,
  ChevronDown,
  ChevronRight,
  Coffee,
  Copy,
  ExternalLink,
  FileCode2,
  FilePlus,
  Folder,
  FolderPlus,
  HardDrive,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  Moon,
  Pencil,
  Power,
  PowerOff,
  Radio,
  RefreshCw,
  RotateCw,
  Search,
  Terminal,
  Trash2,
  Wifi,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { cn } from "../lib/cn";
import { canWakeNode, getPowerStateMeta } from "../lib/node-status";
import { CodeWorkspace, type OpenTab } from "./CodeWorkspace";
import { InlineConfirm, handleTabListKeyDown } from "./ui/InlineConfirm";
import { ModalShell } from "./ModalShell";
import { TerminalDrawer } from "./TerminalDrawer";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";
import { SlidingTabList } from "./ui/SlidingTabIndicator";

interface NodesModalProps {
  open: boolean;
  onClose: () => void;
  onToast: NotifyFn;
  onSelectWorkspace?: (nodeId: string) => void;
  onNodesChanged?: () => void;
}

type TopTab = "machines" | "relays";
type DetailTab = "files" | "terminal";
type NodeFilter = "all" | "online" | "offline";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(ms: number | null | undefined): string {
  if (!ms) return "never";
  const d = new Date(ms);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function formatVersion(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return "";
  return /^v/i.test(trimmed) || !/^\d/.test(trimmed) ? trimmed : `v${trimmed}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.top = "-9999px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

type ConnectOsTab = "unix" | "win" | "win-cmd";

function CopyButton({
  text,
  label = "Copy",
  disabled = false,
  onToast,
}: {
  text: string;
  label?: string;
  disabled?: boolean;
  onToast: NotifyFn;
}) {
  const [copied, setCopied] = useState(false);
  const doCopy = async () => {
    if (disabled) return;
    if (await copyText(text)) {
      setCopied(true);
      onToast("Đã copy vào clipboard.", "success");
      window.setTimeout(() => setCopied(false), 1500);
    } else {
      onToast("Không copy được vào clipboard — tự chọn và copy tay.", "warning");
    }
  };
  return (
    <Button
      variant="subtle"
      size="sm"
      disabled={disabled}
      className="gap-1 shrink-0"
      onClick={() => void doCopy()}
    >
      {copied ? <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400" /> : <Copy aria-hidden="true" className="w-3.5 h-3.5" />}
      <span>{copied ? "Copied" : label}</span>
    </Button>
  );
}

function escapeDoubleQuotedShell(val: string): string {
  return val.replace(/([\\"$`])/g, "\\$1");
}

function escapeDoubleQuotedPowerShell(val: string): string {
  return val.replace(/([`"$])/g, "`$1");
}

function replaceCommandEnvVar(
  cmd: string,
  osTab: "unix" | "win",
  varName: string,
  escapedValue: string,
): string {
  if (osTab === "win") {
    const re = new RegExp(`(\\$env:${varName}=")(?:` + "`." + `|[^"` + "`" + `])*(")`);
    return cmd.replace(re, (_m, p1: string, p2: string) => `${p1}${escapedValue}${p2}`);
  }
  const re = new RegExp(`(${varName}=")(?:\\\\.|[^"\\\\])*(")`);
  return cmd.replace(re, (_m, p1: string, p2: string) => `${p1}${escapedValue}${p2}`);
}

function hasUnfilledCfPlaceholder(cmd: string): boolean {
  return /(?:^|[\s;])(?:\$env:)?SF_CF_CLIENT_(?:ID|SECRET)="<CF_CLIENT_(?:ID|SECRET)>"/.test(cmd);
}

function formatJoinCommand(
  rawCmd: string,
  osTab: "unix" | "win",
  cfClientId: string,
  cfClientSecret: string,
  omitCfHeaders: boolean,
): string {
  if (!rawCmd) return "";
  const idVal = omitCfHeaders ? "" : cfClientId.trim();
  const secretVal = omitCfHeaders ? "" : cfClientSecret.trim();
  const escapeFn = osTab === "win" ? escapeDoubleQuotedPowerShell : escapeDoubleQuotedShell;
  let out = rawCmd;
  if (omitCfHeaders || idVal) {
    out = replaceCommandEnvVar(out, osTab, "SF_CF_CLIENT_ID", escapeFn(idVal));
  }
  if (omitCfHeaders || secretVal) {
    out = replaceCommandEnvVar(out, osTab, "SF_CF_CLIENT_SECRET", escapeFn(secretVal));
  }
  return out;
}

function toPowerShellEncodedCommand(psCmd: string): string {
  const bytes = new Uint8Array(psCmd.length * 2);
  for (let i = 0; i < psCmd.length; i++) {
    const code = psCmd.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = (code >> 8) & 0xff;
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i] ?? 0);
  }
  return `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${btoa(bin)}`;
}

function ConnectDevicePanel({
  joinInfo,
  releasesAvailable,
  cfCredentialsConfigured,
  cfClientId,
  cfClientSecret,
  omitCfHeaders,
  onCfClientIdChange,
  onCfClientSecretChange,
  onOmitCfHeadersChange,
  issuing,
  onIssue,
  onClose,
  onToast,
}: {
  joinInfo: FleetJoinTokenResult | null;
  releasesAvailable?: boolean;
  cfCredentialsConfigured?: boolean;
  cfClientId: string;
  cfClientSecret: string;
  omitCfHeaders: boolean;
  onCfClientIdChange: (v: string) => void;
  onCfClientSecretChange: (v: string) => void;
  onOmitCfHeadersChange: (v: boolean) => void;
  issuing: boolean;
  onIssue: (osTab: ConnectOsTab) => Promise<void>;
  onClose: () => void;
  onToast: NotifyFn;
}) {
  const [osTab, setOsTab] = useState<ConnectOsTab>(() =>
    typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent) ? "win" : "unix",
  );
  const installId = useId();
  const [showManualCfOverride, setShowManualCfOverride] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!joinInfo) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [joinInfo]);

  const remainingMs = joinInfo ? joinInfo.expiresAt - now : 0;
  const expired = joinInfo !== null && remainingMs <= 0;
  const mm = Math.floor(Math.max(0, remainingMs) / 60_000);
  const ss = Math.floor((Math.max(0, remainingMs) % 60_000) / 1000);
  const cfEmbedded = Boolean(joinInfo?.cfCredentialsEmbedded ?? cfCredentialsConfigured);
  const rawCmd = joinInfo ? (osTab === "unix" ? joinInfo.bashCommand : joinInfo.windowsCommand) : "";
  const formattedCmd = formatJoinCommand(
    rawCmd,
    osTab === "unix" ? "unix" : "win",
    cfClientId,
    cfClientSecret,
    omitCfHeaders,
  );
  const missingCfInCmd = !omitCfHeaders && hasUnfilledCfPlaceholder(formattedCmd);
  const activeCmd =
    osTab === "win-cmd" && formattedCmd && !missingCfInCmd
      ? toPowerShellEncodedCommand(formattedCmd)
      : formattedCmd;

  return (
    <div className="flex flex-col min-h-0 max-h-[88dvh]">
      <div className="px-4 py-3 border-b border-white/[0.06] bg-agy-surface/70 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Cable aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0" />
          <span className="text-sm font-semibold text-zinc-100 truncate">
            Connect New Machine (ssh-fleet)
          </span>
        </div>
        <Button size="icon-sm" onClick={onClose} aria-label="Close connect dialog">
          <X aria-hidden="true" className="w-4 h-4" />
        </Button>
      </div>

      <div className="p-4 space-y-3 overflow-y-auto overscroll-contain min-h-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SlidingTabList
            role="tablist"
            onKeyDown={handleTabListKeyDown}
            aria-label="Install OS"
            activeKey={osTab}
            indicatorClassName="rounded-full bg-agy-elevated"
            className="flex items-center gap-0.5 p-0.5 rounded-full bg-agy-surface border border-white/[0.06]"
          >
            {(
              [
                ["unix", "Linux / macOS"],
                ["win", "Windows (PowerShell)"],
                ["win-cmd", "Windows (CMD)"],
              ] as const
            ).map(([k, lbl]) => (
              <Button
                key={k}
                variant="bare"
                size="auto"
                role="tab"
                id={`${installId}-tab-${k}`}
                aria-controls={`${installId}-panel-${k}`}
                tabIndex={osTab === k ? 0 : -1}
                aria-selected={osTab === k}
                onClick={() => setOsTab(k)}
                className={cn(
                  "px-2.5 py-1 text-[11px]",
                  osTab === k
                    ? "text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                {lbl}
              </Button>
            ))}
          </SlidingTabList>
          <div className="flex items-center gap-2">
            {joinInfo && (
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-mono font-medium",
                  expired ? "bg-rose-500 text-white" : "bg-emerald-400 text-zinc-950",
                )}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                {expired ? "token hết hạn" : `còn ${mm}:${String(ss).padStart(2, "0")}`}
              </span>
            )}
            <Button variant="primary" size="sm" disabled={issuing} onClick={() => void onIssue(osTab)}>
              {issuing ? <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /> : <Cable aria-hidden="true" className="w-3.5 h-3.5" />}
              <span>{joinInfo ? "Mint Fresh Token" : "Generate Join Command"}</span>
            </Button>
          </div>
        </div>

        {releasesAvailable === false && (
          <div className="rounded-lg border border-amber-400/25 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200/90">
            Hub chưa có binary release (<code>/dl/sf-*</code>) — chạy{" "}
            <code className="text-amber-200">pnpm build:sf</code> trên VPS (cấu hình{" "}
            <code className="text-amber-200">SF_RELEASES_DIR</code> cho <code>sf hub</code>) trước khi join máy mới.
          </div>
        )}

        <div className="rounded-lg border border-white/[0.06] bg-agy-surface/70 px-3 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {cfEmbedded ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-300/90">
                <Check aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                <span>
                  CF Access Service Token đã tự điền từ server env (<code>SF_CF_CLIENT_ID</code> /{" "}
                  <code>SF_CF_CLIENT_SECRET</code>)
                </span>
              </span>
            ) : (
              <span className="text-[11px] text-zinc-400">
                CF Access Service Token (điền tay trên trình duyệt hoặc set <code>SF_CF_CLIENT_ID</code> /{" "}
                <code>SF_CF_CLIENT_SECRET</code> trong env server)
              </span>
            )}
            <div className="flex items-center gap-3">
              {cfEmbedded && (
                <button
                  type="button"
                  onClick={() => setShowManualCfOverride((v) => !v)}
                  className="text-[11px] text-zinc-400 hover:text-zinc-200 underline underline-offset-2 cursor-pointer"
                >
                  {showManualCfOverride ? "Ẩn ghi đè" : "Ghi đè thủ công"}
                </button>
              )}
              <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={omitCfHeaders}
                  onChange={(e) => onOmitCfHeadersChange(e.target.checked)}
                  className="accent-amber-400 rounded"
                />
                <span>Local/LAN (bỏ qua CF Access)</span>
              </label>
            </div>
          </div>
          {(!cfEmbedded || showManualCfOverride) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                aria-label="CF Access Client ID"
                type="text"
                value={cfClientId}
                onChange={(e) => onCfClientIdChange(e.target.value)}
                disabled={omitCfHeaders}
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  cfEmbedded
                    ? "Để trống để dùng SF_CF_CLIENT_ID từ server"
                    : "CF-Access-Client-Id (vd: ...access)"
                }
                className="h-8 px-2.5 rounded-md bg-agy-canvas border border-white/[0.08] text-[11px] font-mono text-zinc-100 placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50 disabled:opacity-45"
              />
              <input
                aria-label="CF Access Client Secret"
                type="password"
                value={cfClientSecret}
                onChange={(e) => onCfClientSecretChange(e.target.value)}
                disabled={omitCfHeaders}
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  cfEmbedded
                    ? "Để trống để dùng SF_CF_CLIENT_SECRET từ server"
                    : "CF-Access-Client-Secret"
                }
                className="h-8 px-2.5 rounded-md bg-agy-canvas border border-white/[0.08] text-[11px] font-mono text-zinc-100 placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50 disabled:opacity-45"
              />
            </div>
          )}
        </div>

        {joinInfo ? (
          <div role="tabpanel" id={`${installId}-panel-${osTab}`} aria-labelledby={`${installId}-tab-${osTab}`} className="space-y-2">
            <div className="flex items-start gap-2">
              <code className="flex-1 min-w-0 max-h-40 overflow-y-auto overscroll-contain break-all whitespace-pre-wrap rounded-lg border border-white/[0.08] bg-agy-surface px-3 py-2 text-[11.5px] font-mono text-amber-200/90 select-all">
                {activeCmd}
              </code>
              <CopyButton
                text={activeCmd}
                disabled={osTab === "win-cmd" && missingCfInCmd}
                onToast={onToast}
              />
            </div>
            {osTab === "win-cmd" ? (
              missingCfInCmd ? (
                <p className="text-[11px] text-amber-300/90">
                  Điền CF-Access-Client-Id &amp; Secret ở trên (hoặc bật Local/LAN) để tự động mã hoá lệnh chạy được trực tiếp trong CMD (không lỗi ký tự đặc biệt).
                </p>
              ) : (
                <p className="text-[11px] text-emerald-300/90">
                  Lệnh Base64 (<code className="text-emerald-200">-EncodedCommand</code>) chạy trực tiếp được trong cả{" "}
                  <span className="font-medium">cmd.exe</span>, <span className="font-medium">PowerShell</span>, lẫn{" "}
                  <span className="font-medium">Win+R</span> — không dính ký tự <code>$</code>, <code>&lt;</code> hay ngoặc kép. Nếu Windows Console không nhận Ctrl+V, dùng chuột phải hoặc Shift+Insert để dán.
                </p>
              )
            ) : osTab === "win" ? (
              <p className="text-[11px] text-zinc-300">
                Chạy trong <span className="font-medium text-amber-200">Windows PowerShell</span> (nếu muốn chạy trong{" "}
                <code>cmd.exe</code>, chuyển sang tab <span className="font-medium text-amber-200">Windows (CMD)</span>). Nếu cửa sổ Console không nhận Ctrl+V, thử chuột phải hoặc Shift+Insert để dán.
              </p>
            ) : null}
            {joinInfo.hubUrlIsLoopback && (
              <p className="text-[11px] text-amber-300/90">
                Lưu ý: Hub URL hiện là loopback (<code>{joinInfo.hubUrl}</code>). Để connect từ máy khác, cấu hình{" "}
                <code className="text-amber-200">SF_HUB_PUBLIC_URL</code> trong Token Studio hoặc{" "}
                <code className="text-amber-200">SF_PUBLIC_URL</code> trên <code>sf hub</code>.
              </p>
            )}
            {missingCfInCmd && osTab !== "win-cmd" && (
              <p className="text-[11px] text-amber-300/90">
                Lệnh vẫn còn placeholder <code className="text-amber-200">&lt;CF_CLIENT_ID&gt;</code> /{" "}
                <code className="text-amber-200">&lt;CF_CLIENT_SECRET&gt;</code> — điền ở ô trên (hoặc bật Local/LAN nếu không đi qua CF Access) trước khi chạy.
              </p>
            )}
            <p className="text-[11px] text-zinc-500">
              Token dùng 1 lần (hết hạn sau {Math.round(joinInfo.ttlSec / 60)} phút), tải trực tiếp{" "}
              <code>/dl/install.{osTab === "unix" ? "sh" : "ps1"}</code> + binary <code>sf</code> từ Hub (xác thực 2 lớp + SHA-256, không qua URL công khai) và tự cài service nền.
            </p>
          </div>
        ) : (
          <p role="tabpanel" id={`${installId}-panel-${osTab}`} aria-labelledby={`${installId}-tab-${osTab}`} className="text-[11.5px] text-zinc-400">
            Bấm <span className="text-zinc-200 font-medium">Generate Join Command</span> để xin one-time join token từ{" "}
            <code className="text-amber-200/90">sf hub</code> và copy lệnh cài + kết nối 1 dòng.
          </p>
        )}
      </div>
    </div>
  );
}

type PendingConfirm = {
  trigger: HTMLButtonElement;
  message: string;
  confirmLabel: string;
} & (
  | { kind: "removeNode"; node: RemoteNodeSummary }
  | { kind: "power"; node: RemoteNodeSummary; action: "hard-sleep" | "poweroff" }
  | { kind: "rotateRelay" | "removeRelay"; relay: WakeRelaySummary }
  | { kind: "removeEntry"; nodeId: string; entry: RemoteDirEntry }
);

export function NodesModal({
  open,
  onClose,
  onToast,
  onSelectWorkspace,
  onNodesChanged,
}: NodesModalProps) {
  const [topTab, setTopTab] = useState<TopTab>("machines");
  const sectionId = useId();
  const wolId = useId();
  const [hub, setHub] = useState<FleetHubInfo | null>(null);
  const [nodes, setNodes] = useState<RemoteNodeSummary[]>([]);
  const [wakeRelays, setWakeRelays] = useState<WakeRelaySummary[]>([]);
  const [loadingFleet, setLoadingFleet] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const [filterStatus, setFilterStatus] = useState<NodeFilter>("all");
  const [detailTab, setDetailTab] = useState<DetailTab>("files");

  // Connect panel state (proxied to sf hub /api/v1/join-tokens)
  const [connectOpen, setConnectOpen] = useState(false);
  const [joinInfo, setJoinInfo] = useState<FleetJoinTokenResult | null>(null);
  const [cfClientId, setCfClientId] = useState("");
  const [cfClientSecret, setCfClientSecret] = useState("");
  const [omitCfHeaders, setOmitCfHeaders] = useState(false);
  const [issuingJoin, setIssuingJoin] = useState(false);

  // Rename state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [savingRename, setSavingRename] = useState(false);

  // Power / Wake / Keyring / WoL / Update state
  const [powerBusy, setPowerBusy] = useState(false);
  const [wakePanelOpen, setWakePanelOpen] = useState(false);
  const [wakeKeyringPassword, setWakeKeyringPassword] = useState("");
  const [wakingNodeId, setWakingNodeId] = useState<string | null>(null);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [updatingNode, setUpdatingNode] = useState(false);

  const [wolOpen, setWolOpen] = useState(false);
  const [wolMac, setWolMac] = useState("");
  const [wolBroadcast, setWolBroadcast] = useState("");
  const [wolPort, setWolPort] = useState("9");
  const [wolRelayId, setWolRelayId] = useState("");
  const [wolSaving, setWolSaving] = useState(false);

  // File browser / editor state
  const [cwd, setCwd] = useState("");
  const [entries, setEntries] = useState<RemoteDirEntry[]>([]);
  const [treeCache, setTreeCache] = useState<Record<string, RemoteDirEntry[]>>({});
  const treeCacheRef = useRef<Record<string, RemoteDirEntry[]>>({});
  treeCacheRef.current = treeCache;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const [loadingDir, setLoadingDir] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [creating, setCreating] = useState<"file" | "directory" | null>(null);
  const [newEntryName, setNewEntryName] = useState("");

  // Wake Relays tab state
  const [newRelayName, setNewRelayName] = useState("");
  const [creatingRelay, setCreatingRelay] = useState(false);
  const [revealedRelay, setRevealedRelay] = useState<CreateWakeRelayResult | null>(null);
  const [relayBusyId, setRelayBusyId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  useEffect(() => {
    setPendingConfirm(null);
  }, [open, selectedId, topTab, detailTab, cwd, connectOpen]);

  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const cwdRef = useRef("");
  cwdRef.current = cwd;

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedId) ?? null,
    [nodes, selectedId],
  );

  const filteredNodes = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return nodes.filter((n) => {
      if (filterStatus === "online" && !n.online) return false;
      if (filterStatus === "offline" && n.online) return false;
      if (!q) return true;
      return (
        n.name.toLowerCase().includes(q) ||
        n.id.toLowerCase().includes(q) ||
        (n.hostname ?? "").toLowerCase().includes(q) ||
        (n.platform ?? "").toLowerCase().includes(q)
      );
    });
  }, [nodes, filterQuery, filterStatus]);

  const refreshAll = useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoadingFleet(true);
    try {
      const [nodesRes, relaysRes] = await Promise.all([
        api.listNodes(),
        api.listWakeRelays().catch(() => ({ wakeRelays: [] as WakeRelaySummary[] })),
      ]);
      setHub(nodesRes.hub);
      setNodes(nodesRes.nodes);
      setWakeRelays(relaysRes.wakeRelays);
      return nodesRes.nodes;
    } catch {
      return null;
    } finally {
      if (showSpinner) setLoadingFleet(false);
    }
  }, []);

  const fetchTreeDirs = useCallback(async (nodeId: string, rel: string): Promise<RemoteDirEntry[]> => {
    const res = await api.nodeList(nodeId, rel);
    return res.entries
      .filter((e) => e.type === "directory")
      .sort((a, b) => a.name.localeCompare(b.name));
  }, []);

  const loadDir = useCallback(
    async (nodeId: string, dirPath: string) => {
      setLoadingDir(true);
      setDirError(null);
      try {
        const res = await api.nodeList(nodeId, dirPath);
        if (selectedIdRef.current !== nodeId) return;
        const sorted = [...res.entries].sort((a, b) =>
          a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
        );
        const dirs = sorted.filter((e) => e.type === "directory");
        setEntries(sorted);
        setCwd(dirPath);
        setTreeCache((prev) => {
          const next = { ...prev, [dirPath]: dirs };
          treeCacheRef.current = next;
          return next;
        });

        const chain: string[] = [""];
        if (dirPath) {
          const parts = dirPath.split("/");
          for (let i = 1; i <= parts.length; i++) chain.push(parts.slice(0, i).join("/"));
        }
        const missing = chain
          .slice(0, -1)
          .filter((p) => p !== dirPath && treeCacheRef.current[p] === undefined);
        if (missing.length > 0) {
          const loaded = await Promise.all(
            missing.map(async (p) => [p, await fetchTreeDirs(nodeId, p)] as const),
          );
          if (selectedIdRef.current !== nodeId) return;
          setTreeCache((prev) => {
            const next = { ...prev };
            for (const [p, list] of loaded) next[p] = list;
            treeCacheRef.current = next;
            return next;
          });
        }
        setExpanded((prev) => {
          const next = { ...prev };
          for (const p of chain.slice(0, -1)) next[p] = true;
          return next;
        });
      } catch (err) {
        if (selectedIdRef.current !== nodeId) return;
        setEntries([]);
        setDirError(err instanceof Error ? err.message : String(err));
      } finally {
        if (selectedIdRef.current === nodeId) setLoadingDir(false);
      }
    },
    [fetchTreeDirs],
  );

  const toggleTreeExpand = useCallback(
    async (nodeId: string, path: string) => {
      if (expanded[path]) {
        setExpanded((prev) => ({ ...prev, [path]: false }));
        return;
      }
      if (treeCacheRef.current[path] === undefined) {
        setTreeLoading((prev) => ({ ...prev, [path]: true }));
        try {
          const dirs = await fetchTreeDirs(nodeId, path);
          if (selectedIdRef.current !== nodeId) return;
          setTreeCache((prev) => {
            const next = { ...prev, [path]: dirs };
            treeCacheRef.current = next;
            return next;
          });
        } catch (err) {
          onToast(err instanceof Error ? err.message : "Failed to load folders", "error");
          return;
        } finally {
          if (selectedIdRef.current === nodeId) {
            setTreeLoading((prev) => ({ ...prev, [path]: false }));
          }
        }
      }
      setExpanded((prev) => ({ ...prev, [path]: true }));
    },
    [expanded, fetchTreeDirs, onToast],
  );

  useEffect(() => {
    if (!open) {
      // Clear transient sensitive values when closing modal.
      setConnectOpen(false);
      setJoinInfo(null);
      setCfClientId("");
      setCfClientSecret("");
      setOmitCfHeaders(false);
      setRevealedRelay(null);
      setWakeKeyringPassword("");
      setUnlockPassword("");
      setWakingNodeId(null);
      return;
    }
    void refreshAll(true);
    const timer = window.setInterval(() => void refreshAll(false), 5000);
    return () => window.clearInterval(timer);
  }, [open, refreshAll]);

  // Poll rapidly while waiting for a woken machine to come back online.
  useEffect(() => {
    if (!open || !wakingNodeId) return;
    let attempts = 0;
    const targetId = wakingNodeId;
    const timer = window.setInterval(() => {
      attempts += 1;
      void refreshAll(false).then((latest) => {
        const match = latest?.find((n) => n.id === targetId);
        if (match && match.online && match.powerState !== "soft-sleep") {
          setWakingNodeId(null);
          onToast(`${match.name} đã online trở lại!`, "success");
          onNodesChanged?.();
          if (selectedIdRef.current === targetId) {
            void loadDir(targetId, cwdRef.current);
          }
          return;
        }
        if (attempts >= 30) {
          setWakingNodeId(null);
          onToast("Đã hết 60s đợi máy wake online — kiểm tra lại LAN/ESP32 hoặc bật thủ công.", "warning");
        }
      });
    }, 2000);
    return () => window.clearInterval(timer);
  }, [open, wakingNodeId, refreshAll, loadDir, onToast, onNodesChanged]);

  const toggleWolPanel = useCallback(() => {
    if (!selectedNode) return;
    setWolOpen((prev) => {
      const next = !prev;
      if (next) {
        setWolMac(selectedNode.wol?.mac || selectedNode.macAddrs?.[0] || "");
        setWolBroadcast(selectedNode.wol?.broadcastIp || selectedNode.broadcastIp || "");
        setWolPort(String(selectedNode.wol?.port || 9));
        setWolRelayId(selectedNode.wol?.wakeRelayId || wakeRelays[0]?.id || "");
      }
      return next;
    });
  }, [selectedNode, wakeRelays]);

  const selectNode = useCallback(
    (node: RemoteNodeSummary | null) => {
      const id = node?.id ?? null;
      setSelectedId(id);
      setRenamingId(null);
      setWakePanelOpen(false);
      setWakeKeyringPassword("");
      setUnlockPassword("");
      setWolOpen(false);
      setEntries([]);
      treeCacheRef.current = {};
      setTreeCache({});
      setExpanded({});
      setTreeLoading({});
      setDirError(null);
      setCwd("");
      setTabs([]);
      setActivePath(null);
      setDetailTab("files");
      if (node && node.online) {
        void loadDir(node.id, "");
      }
    },
    [loadDir],
  );

  const issueJoinToken = async (osTab: ConnectOsTab = "unix") => {
    if (issuingJoin) return;
    setIssuingJoin(true);
    try {
      const res = await api.createNodeJoinToken();
      setJoinInfo(res.connect);
      const rawCmd = osTab === "unix" ? res.connect.bashCommand : res.connect.windowsCommand;
      const formatted = formatJoinCommand(
        rawCmd,
        osTab === "unix" ? "unix" : "win",
        cfClientId,
        cfClientSecret,
        omitCfHeaders,
      );
      if (osTab === "win-cmd") {
        const missingCf = !omitCfHeaders && hasUnfilledCfPlaceholder(formatted);
        if (missingCf) {
          onToast(
            "Đã tạo join token — điền CF-Access-Client-Id & Secret ở trên (hoặc bật Local/LAN) để mã hoá lệnh cho CMD.",
            "warning",
          );
          return;
        }
        const encoded = toPowerShellEncodedCommand(formatted);
        if (await copyText(encoded)) {
          onToast(
            "Đã tạo join token (hết hạn sau 5 phút) và copy lệnh Windows CMD (Base64).",
            "success",
          );
        } else {
          onToast("Đã tạo join token — copy lệnh CMD bên dưới.", "success");
        }
        return;
      }
      const osLabel = osTab === "win" ? "Windows PowerShell" : "Linux/macOS";
      if (await copyText(formatted)) {
        onToast(`Đã tạo join token (hết hạn sau 5 phút) và copy lệnh ${osLabel}.`, "success");
      } else {
        onToast("Đã tạo join token — copy lệnh bên dưới.", "success");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to issue join token", "error");
    } finally {
      setIssuingJoin(false);
    }
  };

  const commitRename = async () => {
    if (!selectedNode || savingRename) return;
    const clean = renameDraft.trim();
    if (!clean) return;
    setSavingRename(true);
    try {
      await api.renameNode(selectedNode.id, clean);
      setRenamingId(null);
      await refreshAll(false);
      onNodesChanged?.();
      onToast(`Đã đổi tên thành "${clean}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to rename machine", "error");
    } finally {
      setSavingRename(false);
    }
  };

  const runPowerAction = (
    node: RemoteNodeSummary,
    action: NodePowerAction,
    opts?: { trigger?: HTMLButtonElement; keyringPassword?: string },
  ) => {
    if (powerBusy) return;
    if (action === "hard-sleep" || action === "poweroff") {
      if (!opts?.trigger) return;
      setPendingConfirm({
        kind: "power", node, action, trigger: opts.trigger,
        confirmLabel: action === "hard-sleep" ? "Hard Sleep" : "Power Off",
        message: action === "hard-sleep"
          ? `Đưa "${node.name}" vào Hard Sleep (S3)? Nếu không có ESP32 Wake Relay cùng LAN sẽ không wake từ xa được.`
          : `Tắt nguồn hoàn toàn "${node.name}"?`,
      });
      return;
    }
    void executePowerAction(node, action, opts);
  };

  const removeNode = async (node: RemoteNodeSummary) => {
    try {
      await api.deleteNode(node.id);
      if (selectedIdRef.current === node.id) selectNode(null);
      await refreshAll(false);
      onNodesChanged?.();
      onToast(`Đã xoá "${node.name}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete node", "error");
    }
  };

  const executePowerAction = async (
    node: RemoteNodeSummary,
    action: NodePowerAction,
    opts?: { keyringPassword?: string },
  ) => {
    if (powerBusy) return;
    setPowerBusy(true);
    const pw = opts?.keyringPassword;
    setWakeKeyringPassword("");
    try {
      const res = await api.nodePower(node.id, {
        action,
        ...(pw ? { keyringPassword: pw } : {}),
      });
      if (!res.ok) {
        onToast(res.error || `Action ${action} failed`, "error");
        return;
      }
      if (action === "wake") {
        setWakePanelOpen(false);
        if (res.method === "direct-soft-wake") {
          onToast(`${node.name} đã bật lại (soft-wake).`, "success");
          void loadDir(node.id, cwdRef.current);
        } else {
          setWakingNodeId(node.id);
          onToast(
            `Đã gửi Magic Packet tới ${node.name} — đang đợi agent online…`,
            "success",
          );
        }
      } else {
        onToast(`Đã gửi lệnh "${action}" tới ${node.name}.`, "success");
      }
      await refreshAll(false);
      onNodesChanged?.();
    } catch (err) {
      onToast(err instanceof Error ? err.message : `Power action "${action}" failed`, "error");
    } finally {
      setPowerBusy(false);
    }
  };

  const submitUnlockKeyring = async () => {
    if (!selectedNode || !unlockPassword || unlockBusy) return;
    const pw = unlockPassword;
    setUnlockPassword("");
    setUnlockBusy(true);
    try {
      const res = await api.unlockNodeKeyring(selectedNode.id, pw);
      if (!res.ok) {
        onToast(res.error || "Mở khóa keyring thất bại", "error");
      } else {
        onToast(`Đã mở khóa keyring trên ${selectedNode.name}.`, "success");
      }
      await refreshAll(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Unlock keyring failed", "error");
    } finally {
      setUnlockBusy(false);
    }
  };

  const triggerAgentUpdate = async (node: RemoteNodeSummary) => {
    if (updatingNode) return;
    setUpdatingNode(true);
    try {
      const res = await api.updateNodeAgent(node.id);
      if (!res.ok) {
        onToast(res.error || "Update agent failed", "error");
      } else if (res.updated) {
        onToast(
          `${node.name} đã cập nhật lên ${res.version || "bản mới nhất"} và đang restart…`,
          "success",
        );
      } else {
        onToast(`${node.name} đang ở bản mới nhất (${res.version || "current"}).`, "success");
      }
      await refreshAll(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Update failed", "error");
    } finally {
      setUpdatingNode(false);
    }
  };

  const saveWolConfig = async () => {
    if (!selectedNode || wolSaving) return;
    const mac = wolMac.trim();
    const relayId = wolRelayId.trim();
    if (!mac || !relayId) {
      onToast("Cần nhập MAC address và chọn ESP32 Wake Relay.", "error");
      return;
    }
    const portNum = Number(wolPort) || 9;
    setWolSaving(true);
    try {
      await api.updateNodeWol(selectedNode.id, {
        mac,
        broadcastIp: wolBroadcast.trim() || undefined,
        port: portNum > 0 && portNum <= 65535 ? portNum : 9,
        wakeRelayId: relayId,
      });
      setWolOpen(false);
      await refreshAll(false);
      onNodesChanged?.();
      onToast(`Đã bind Wake-on-LAN cho ${selectedNode.name}.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save WoL config", "error");
    } finally {
      setWolSaving(false);
    }
  };

  const unbindWolConfig = async () => {
    if (!selectedNode || wolSaving) return;
    setWolSaving(true);
    try {
      await api.updateNodeWol(selectedNode.id, null);
      setWolOpen(false);
      await refreshAll(false);
      onNodesChanged?.();
      onToast(`Đã gỡ cấu hình Wake-on-LAN của ${selectedNode.name}.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to unbind WoL", "error");
    } finally {
      setWolSaving(false);
    }
  };

  const createRelay = async () => {
    const name = newRelayName.trim();
    if (!name || creatingRelay) return;
    setCreatingRelay(true);
    try {
      const res = await api.createWakeRelay(name);
      setNewRelayName("");
      setRevealedRelay(res);
      await refreshAll(false);
      onToast(`Đã tạo ESP32 Wake Relay "${res.relay.name}". Copy token 1 lần bên dưới.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to create wake relay", "error");
    } finally {
      setCreatingRelay(false);
    }
  };

  const rotateRelay = async (relay: WakeRelaySummary) => {
    setRelayBusyId(relay.id);
    try {
      const res = await api.rotateWakeRelay(relay.id);
      setRevealedRelay(res);
      await refreshAll(false);
      onToast(`Đã cấp token mới cho relay "${relay.name}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to rotate relay token", "error");
    } finally {
      setRelayBusyId(null);
    }
  };

  const removeRelay = async (relay: WakeRelaySummary) => {
    setRelayBusyId(relay.id);
    try {
      await api.deleteWakeRelay(relay.id);
      if (revealedRelay?.relay.id === relay.id) setRevealedRelay(null);
      await refreshAll(false);
      onToast(`Đã xoá Wake Relay "${relay.name}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete relay", "error");
    } finally {
      setRelayBusyId(null);
    }
  };

  // Remote File Explorer helpers
  const openFile = async (filePath: string) => {
    if (!selectedId) return;
    const existing = tabs.find((t) => t.path === filePath);
    if (existing) {
      setActivePath(filePath);
      return;
    }
    try {
      const file = await api.nodeRead(selectedId, filePath);
      setTabs((prev) => [
        ...prev,
        {
          path: filePath,
          language: file.language,
          content: file.content,
          savedContent: file.content,
          hash: file.hash,
        },
      ]);
      setActivePath(filePath);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to read file", "error");
    }
  };

  const saveTab = async (filePath: string) => {
    if (!selectedId) return;
    const tab = tabs.find((t) => t.path === filePath);
    if (!tab) return;
    try {
      const res = await api.nodeWrite(selectedId, filePath, tab.content);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === filePath ? { ...t, savedContent: t.content, hash: res.hash } : t,
        ),
      );
      onToast(`Đã lưu ${filePath} lên node.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save file", "error");
    }
  };

  const reloadTab = async (filePath: string) => {
    if (!selectedId) return;
    try {
      const file = await api.nodeRead(selectedId, filePath);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === filePath
            ? {
                ...t,
                content: file.content,
                savedContent: file.content,
                hash: file.hash,
                language: file.language,
              }
            : t,
        ),
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to reload file", "error");
    }
  };

  const submitNewEntry = async () => {
    const name = newEntryName.trim();
    const kind = creating;
    setCreating(null);
    setNewEntryName("");
    if (!name || !kind || !selectedId) return;
    if (name.includes("/") || name.includes("\\") || name === ".." || name === ".") {
      onToast("Tên không hợp lệ", "error");
      return;
    }
    const targetPath = cwd ? `${cwd}/${name}` : name;
    try {
      if (kind === "directory") {
        await api.nodeMkdir(selectedId, targetPath);
        await loadDir(selectedId, cwdRef.current);
      } else {
        await api.nodeWrite(selectedId, targetPath, "");
        await loadDir(selectedId, cwdRef.current);
        await openFile(targetPath);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to create path", "error");
    }
  };

  const removeEntry = async (nodeId: string, entry: RemoteDirEntry) => {
    try {
      await api.nodeDelete(nodeId, entry.path);
      setTabs((prev) =>
        prev.filter((t) => t.path !== entry.path && !t.path.startsWith(`${entry.path}/`)),
      );
      setActivePath((prev) =>
        prev && (prev === entry.path || prev.startsWith(`${entry.path}/`)) ? null : prev,
      );
      await loadDir(nodeId, cwdRef.current);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete", "error");
    }
  };

  const renderFolderTree = (nodeId: string, parentPath: string, depth: number): ReactNode =>
    (treeCache[parentPath] ?? []).map((entry) => (
      <div key={entry.path}>
        <div
          className={cn(
            "flex items-center gap-1 pr-1.5 py-1 md:py-0.5 min-h-8 md:min-h-0 cursor-pointer transition-colors",
            cwd === entry.path
              ? "bg-white/[0.08] text-zinc-50"
              : "text-zinc-300 hover:bg-white/[0.045]",
          )}
          style={{ paddingLeft: `${6 + depth * 12}px` }}
        >
          <button
            type="button"
            aria-label={expanded[entry.path] ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
            aria-expanded={!!expanded[entry.path]}
            onClick={() => void toggleTreeExpand(nodeId, entry.path)}
            className="shrink-0 w-5 h-5 flex items-center justify-center text-zinc-500 hover:text-zinc-200"
          >
            {treeLoading[entry.path] ? (
              <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
            ) : expanded[entry.path] ? (
              <ChevronDown aria-hidden="true" className="w-3 h-3" />
            ) : (
              <ChevronRight aria-hidden="true" className="w-3 h-3" />
            )}
          </button>
          <button
            type="button"
            className="flex flex-1 items-center gap-1 min-w-0 text-left truncate"
            onClick={() => void loadDir(nodeId, entry.path)}
          >
            {/^[A-Za-z]:$/.test(entry.path) ? (
              <HardDrive aria-hidden="true" className="w-3.5 h-3.5 text-coastal-300 shrink-0" />
            ) : (
              <Folder aria-hidden="true" className="w-3.5 h-3.5 text-amber-400/75 shrink-0" />
            )}
            <span className="truncate text-xs font-mono">{entry.name}</span>
          </button>
        </div>
        {expanded[entry.path] && renderFolderTree(nodeId, entry.path, depth + 1)}
      </div>
    ));

  const crumbs = cwd ? cwd.split("/") : [];
  const isDriveListRoot =
    cwd === "" && entries.length > 0 && entries.every((e) => /^[A-Za-z]:$/.test(e.path));
  const onlineRelaysCount = wakeRelays.filter((r) => r.online).length;
  const selectedCanWake = selectedNode ? canWakeNode(selectedNode) : false;
  const selectedPowerMeta = selectedNode ? getPowerStateMeta(selectedNode) : null;
  const isKeepAwake = selectedNode?.powerState === "keep-awake";

  const handleMainClose = useCallback(() => {
    if (connectOpen) {
      setConnectOpen(false);
    } else {
      onClose();
    }
  }, [connectOpen, onClose]);

  const confirmation = pendingConfirm && (
    <InlineConfirm
      key={pendingConfirm.message}
      danger
      message={pendingConfirm.message}
      confirmLabel={pendingConfirm.confirmLabel}
      busy={
        pendingConfirm.kind === "power"
          ? powerBusy
          : "relay" in pendingConfirm && relayBusyId === pendingConfirm.relay.id
      }
      onCancel={() => {
        setPendingConfirm(null);
        pendingConfirm.trigger.focus();
      }}
      onConfirm={() => {
        setPendingConfirm(null);
        switch (pendingConfirm.kind) {
          case "removeNode":
            return void removeNode(pendingConfirm.node);
          case "power":
            return void executePowerAction(pendingConfirm.node, pendingConfirm.action);
          case "rotateRelay":
            return void rotateRelay(pendingConfirm.relay);
          case "removeRelay":
            return void removeRelay(pendingConfirm.relay);
          case "removeEntry":
            return void removeEntry(pendingConfirm.nodeId, pendingConfirm.entry);
        }
      }}
    />
  );

  return (
    <>
    <ModalShell
      open={open}
      onClose={handleMainClose}
      ariaLabel="Fleet & Remote Nodes"
      mobileSize="full"
      panelClassName="sm:w-[min(1260px,96vw)] sm:h-[min(820px,88vh)] bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
    >
      {/* Header */}
      <div className="px-3 sm:px-4 py-2 sm:py-1.5 sm:min-h-12 flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-white/[0.06] shrink-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1 sm:flex-none">
          <div className="flex items-center gap-2 min-w-0">
            <Laptop aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0" />
            <span className="text-sm font-semibold text-zinc-100 truncate">
              Fleet &amp; Remote Nodes
            </span>
          </div>

          {hub?.reachable && hub.version && (
            <span className="hidden lg:inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-zinc-700 text-zinc-100 text-[10.5px] font-mono">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              sf hub {formatVersion(hub.version)}
            </span>
          )}

          {/* Mobile: keep close/refresh on the title row */}
          <div className="sm:hidden ml-auto flex items-center gap-1">
            <Button
              size="icon-sm"
              title="Refresh Fleet"
              aria-label="Refresh Fleet"
              onClick={() => void refreshAll(true)}
              disabled={loadingFleet}
            >
              <RefreshCw aria-hidden="true" className={cn("w-4 h-4", loadingFleet && "animate-spin")} />
            </Button>
            <Button size="icon-sm" onClick={onClose} aria-label="Close">
              <X aria-hidden="true" className="w-4 h-4" />
            </Button>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto sm:contents">
          <SlidingTabList
            role="tablist"
            onKeyDown={handleTabListKeyDown}
            aria-label="Nodes sections"
            activeKey={topTab}
            indicatorClassName="rounded-full bg-agy-elevated"
            className="flex flex-1 sm:flex-none items-center gap-0.5 p-0.5 rounded-full bg-agy-sidebar border border-white/[0.06]"
          >
            <Button
              variant="bare"
              size="auto"
              role="tab"
              id={`${sectionId}-tab-machines`}
              aria-controls={`${sectionId}-panel-machines`}
              tabIndex={topTab === "machines" ? 0 : -1}
              aria-selected={topTab === "machines"}
              onClick={() => setTopTab("machines")}
              className={cn(
                "px-3 py-1 text-xs gap-1.5",
                topTab === "machines"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200",
              )}
            >
              <span>Machines</span>
              <span className="tabular-nums text-[10.5px] font-mono text-zinc-400">{nodes.length}</span>
            </Button>
            <Button
              variant="bare"
              size="auto"
              role="tab"
              id={`${sectionId}-tab-relays`}
              aria-controls={`${sectionId}-panel-relays`}
              tabIndex={topTab === "relays" ? 0 : -1}
              aria-selected={topTab === "relays"}
              onClick={() => setTopTab("relays")}
              className={cn(
                "px-3 py-1 text-xs gap-1.5",
                topTab === "relays"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200",
              )}
            >
              <Radio aria-hidden="true" className="w-3.5 h-3.5 text-amber-300" />
              <span>Wake Relays</span>
              <span className="tabular-nums text-[10.5px] font-mono text-zinc-400">
                {onlineRelaysCount}/{wakeRelays.length}
              </span>
            </Button>
          </SlidingTabList>

          <Button
            size="sm"
            className="sm:hidden shrink-0"
            variant={connectOpen ? "primary" : "secondary"}
            onClick={() => setConnectOpen((v) => !v)}
          >
            <Cable aria-hidden="true" className="w-3.5 h-3.5" />
            <span>Connect</span>
          </Button>
        </div>

        <div className="hidden sm:flex items-center gap-1.5 sm:ml-auto">
          <Button
            size="sm"
            variant={connectOpen ? "primary" : "secondary"}
            onClick={() => setConnectOpen((v) => !v)}
          >
            <Cable aria-hidden="true" className="w-3.5 h-3.5" />
            <span>Connect Device</span>
          </Button>
          <Button
            size="icon-sm"
            title="Refresh Fleet"
            aria-label="Refresh Fleet"
            onClick={() => void refreshAll(true)}
            disabled={loadingFleet}
          >
            <RefreshCw aria-hidden="true" className={cn("w-4 h-4", loadingFleet && "animate-spin")} />
          </Button>
          <Button size="icon-sm" onClick={onClose} aria-label="Close">
            <X aria-hidden="true" className="w-4 h-4" />
          </Button>
        </div>
      </div>

      {/* Hub reachability banner */}
      {hub && (!hub.configured || !hub.reachable) && (
        <div className="px-4 py-2 border-b border-rose-500/25 bg-rose-950/40 text-xs text-rose-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <span>
            <strong className="font-semibold">sf hub chưa sẵn sàng:</strong>{" "}
            {hub.error || "Không kết nối được tới ssh-fleet hub"}
          </span>
          <span className="font-mono text-[11px] text-rose-300/90">
            Kiểm tra SF_HUB_URL ({hub.url}) &amp; SF_HUB_TOKEN
          </span>
        </div>
      )}

      {/* Main content */}
      {topTab === "relays" ? (
        <div role="tabpanel" id={`${sectionId}-panel-${topTab}`} aria-labelledby={`${sectionId}-tab-${topTab}`} className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-4">
          {pendingConfirm && "relay" in pendingConfirm && confirmation}
          <div className="rounded-xl border border-white/[0.08] bg-agy-surface p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-zinc-100">
                  ESP32 Wake Relays (Wake-on-LAN qua Cloud)
                </h3>
                <p className="text-[11.5px] text-zinc-400 mt-0.5">
                  Tạo relay để lấy token kết nối nạp vào ESP32 trong LAN nhà mày (<code className="text-amber-200">/hub/ws/wake</code>).
                </p>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Nếu domain đi qua Cloudflare Access, firmware ESP32 cần gửi thêm header{" "}
                  <code className="text-zinc-300">CF-Access-Client-Id</code> &amp;{" "}
                  <code className="text-zinc-300">CF-Access-Client-Secret</code> cùng{" "}
                  <code className="text-zinc-300">Authorization: Bearer &lt;token&gt;</code>.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  aria-label="Tên Wake Relay"
                  spellCheck={false}
                  value={newRelayName}
                  onChange={(e) => setNewRelayName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void createRelay();
                  }}
                  placeholder="Tên relay (vd: Home-LAN-ESP32)"
                  className="h-8 w-52 px-2.5 rounded-lg bg-agy-canvas border border-white/[0.09] text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                />
                <Button
                  size="sm"
                  variant="primary"
                  disabled={creatingRelay || !newRelayName.trim()}
                  onClick={() => void createRelay()}
                >
                  {creatingRelay ? "Creating…" : "Create Relay"}
                </Button>
              </div>
            </div>

            {revealedRelay && (
              <div className="rounded-xl border border-amber-400/30 bg-amber-950/30 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-amber-200">
                    Token 1 lần cho relay “{revealedRelay.relay.name}” ({revealedRelay.relay.id})
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => setRevealedRelay(null)}>
                    Dismiss
                  </Button>
                </div>
                <p className="text-[11px] text-amber-300/90">
                  Lưu ngay — token này không được lưu dạng plaintext trên Hub và chỉ hiển thị 1 lần duy nhất.
                </p>
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-mono text-zinc-400 w-16 shrink-0">Token</span>
                    <code className="flex-1 min-w-0 overflow-x-auto overscroll-contain rounded-lg bg-agy-canvas border border-white/[0.08] px-2.5 py-1.5 text-[11.5px] font-mono text-amber-200 select-all">
                      {revealedRelay.token}
                    </code>
                    <CopyButton text={revealedRelay.token} onToast={onToast} />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-mono text-zinc-400 w-16 shrink-0">WS URL</span>
                    <code className="flex-1 min-w-0 overflow-x-auto overscroll-contain rounded-lg bg-agy-canvas border border-white/[0.08] px-2.5 py-1.5 text-[11.5px] font-mono text-zinc-200 select-all">
                      {revealedRelay.wsUrl}
                    </code>
                    <CopyButton text={revealedRelay.wsUrl} onToast={onToast} />
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2">
            {wakeRelays.length === 0 ? (
              <div className="rounded-xl border border-white/[0.06] bg-agy-surface/50 p-6 text-center text-xs text-zinc-500">
                Chưa có ESP32 Wake Relay nào. Tạo relay ở trên để kết nối phần cứng WoL.
              </div>
            ) : (
              wakeRelays.map((relay) => (
                <div
                  key={relay.id}
                  className="rounded-xl border border-white/[0.08] bg-agy-surface px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={cn(
                        "w-2 h-2 rounded-full shrink-0",
                        relay.online ? "bg-emerald-400" : "bg-zinc-600",
                      )}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-zinc-100 truncate">
                          {relay.name}
                        </span>
                        <code className="text-[10.5px] font-mono text-zinc-400">{relay.id}</code>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-mono font-medium",
                            relay.online
                              ? "bg-emerald-400 text-zinc-950"
                              : "bg-zinc-700 text-zinc-100",
                          )}
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                          {relay.online ? "online" : "offline"}
                        </span>
                      </div>
                      <div className="tabular-nums text-[11px] text-zinc-500 font-mono mt-0.5">
                        {relay.firmwareVersion ? `fw ${relay.firmwareVersion} · ` : ""}
                        last seen: {formatTime(relay.lastSeenAt)}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={relayBusyId === relay.id}
                      onClick={(e) => setPendingConfirm({
                        kind: "rotateRelay", relay, trigger: e.currentTarget,
                        message: `Rotate token của relay "${relay.name}"? Token cũ sẽ bị ngắt ngay lập tức.`,
                        confirmLabel: "Rotate Token",
                      })}
                    >
                      <RotateCw aria-hidden="true" className="w-3.5 h-3.5" />
                      <span>Rotate Token</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={relayBusyId === relay.id}
                      onClick={(e) => setPendingConfirm({
                        kind: "removeRelay", relay, trigger: e.currentTarget,
                        message: `Xoá Wake Relay "${relay.name}" (${relay.id})?`,
                        confirmLabel: "Xoá relay",
                      })}
                    >
                      <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div role="tabpanel" id={`${sectionId}-panel-${topTab}`} aria-labelledby={`${sectionId}-tab-${topTab}`} className="flex-1 min-h-0 flex flex-col md:flex-row">
          {/* Mobile machine picker: search + status + horizontal chips (no cramped 208px list) */}
          <div className="md:hidden shrink-0 border-b border-white/[0.06] bg-agy-sidebar/40 px-2 py-2 space-y-1.5">
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1 min-w-0">
                <Search aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  aria-label="Tìm máy"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="Tìm máy…"
                  className="w-full h-8 pl-8 pr-2.5 rounded-lg bg-agy-canvas border border-white/[0.08] text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                />
              </div>
              <div className="flex items-center gap-0.5 p-0.5 rounded-full bg-agy-canvas border border-white/[0.06] shrink-0">
                {(
                  [
                    ["all", "All"],
                    ["online", "Online"],
                    ["offline", "Offline"],
                  ] as const
                ).map(([k, lbl]) => (
                  <Button
                    key={k}
                    variant="bare"
                    size="auto"
                    onClick={() => setFilterStatus(k)}
                    className={cn(
                      "tabular-nums h-[26px] px-2 text-[10px] rounded-full",
                      filterStatus === k
                        ? "bg-agy-elevated text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200",
                    )}
                  >
                    {lbl}
                  </Button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto overscroll-contain scrollbar-none">
              {filteredNodes.length === 0 ? (
                <p className="px-1 py-1.5 text-[11.5px] text-zinc-500">
                  {nodes.length === 0
                    ? "Chưa có machine nào trên sf hub. Bấm Connect để thêm máy."
                    : "Không có machine khớp bộ lọc."}
                </p>
              ) : (
                filteredNodes.map((node) => {
                  const pm = getPowerStateMeta(node);
                  const isActive = node.id === selectedId;
                  return (
                    <button
                      key={node.id}
                      type="button"
                      aria-current={isActive}
                      onClick={() => selectNode(node)}
                      title={pm.label}
                      className={cn(
                        "shrink-0 inline-flex items-center gap-1.5 h-9 px-2.5 rounded-full border text-xs transition-colors",
                        isActive
                          ? "bg-agy-elevated border-white/[0.14] text-zinc-100"
                          : "bg-agy-surface/70 border-white/[0.08] text-zinc-300",
                      )}
                    >
                      <span className={cn("w-2 h-2 rounded-full shrink-0", pm.dotClass)} />
                      <span className="max-w-[150px] truncate">{node.name}</span>
                      {node.isVps && (
                        <span className="text-[9px] font-mono px-1 rounded-full font-medium bg-amber-400 text-zinc-950">
                          VPS
                        </span>
                      )}
                      {node.online && node.keyringLocked === true && (
                        <Lock aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Desktop machine sidebar */}
          <div className="hidden md:flex md:w-64 shrink-0 border-r border-white/[0.06] flex-col bg-agy-sidebar/40">
            <div className="p-2 space-y-1.5 border-b border-white/[0.06]">
              <div className="relative">
                <Search aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  aria-label="Tìm máy"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="Tìm máy…"
                  className="w-full h-8 pl-8 pr-2.5 rounded-lg bg-agy-canvas border border-white/[0.08] text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                />
              </div>
              <div className="flex items-center gap-1">
                {(
                  [
                    ["all", `All (${nodes.length})`],
                    ["online", `Online (${nodes.filter((n) => n.online).length})`],
                    ["offline", `Offline (${nodes.filter((n) => !n.online).length})`],
                  ] as const
                ).map(([k, lbl]) => (
                  <Button
                    key={k}
                    variant="bare"
                    size="auto"
                    onClick={() => setFilterStatus(k)}
                    className={cn(
                      "tabular-nums px-2 py-0.5 text-[10.5px]",
                      filterStatus === k
                        ? "bg-agy-elevated text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200",
                    )}
                  >
                    {lbl}
                  </Button>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto overscroll-contain p-1.5 space-y-0.5">
              {filteredNodes.length === 0 && (
                <p className="px-2 py-3 text-[11.5px] text-zinc-500 leading-relaxed">
                  {nodes.length === 0
                    ? "Chưa có machine nào trên sf hub. Bấm Connect Device ở góc trên để thêm máy."
                    : "Không có machine nào khớp bộ lọc."}
                </p>
              )}
              {filteredNodes.map((node) => {
                const pm = getPowerStateMeta(node);
                const wakeable = canWakeNode(node);
                return (
                  <button
                    type="button"
                    aria-current={node.id === selectedId}
                    key={node.id}
                    className={cn(
                      "group w-full text-left rounded-lg px-2 py-1.5 cursor-pointer border transition-colors",
                      node.id === selectedId
                        ? "bg-white/[0.07] border-white/[0.1]"
                        : "border-transparent hover:bg-white/[0.04]",
                    )}
                    onClick={() => selectNode(node)}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span
                        title={pm.label}
                        className={cn("w-2 h-2 rounded-full shrink-0", pm.dotClass)}
                      />
                      <span className="text-xs font-medium text-zinc-100 truncate flex-1">
                        {node.name}
                      </span>
                      {node.isVps && (
                        <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-mono font-medium shrink-0">
                          VPS
                        </span>
                      )}
                      {node.online && node.keyringLocked === true && (
                        <span title="GNOME keyring locked">
                          <Lock aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />
                        </span>
                      )}
                    </span>
                    <span className="pl-3.5 mt-0.5 flex items-center justify-between gap-1 text-[10.5px] text-zinc-500">
                      <span className="truncate">
                        {node.hostname || node.id}
                        {node.platform ? ` · ${node.platform}` : ""}
                      </span>
                      {(node.powerState !== "active" || wakeable) && (
                        <span className="shrink-0 font-mono text-[10px] text-zinc-400">
                          {node.powerState !== "active" ? node.powerState : ""}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right detail pane */}
          <div className="flex-1 min-w-0 min-h-0 flex flex-col">
            {!selectedNode ? (
              <div className="flex-1 flex items-center justify-center p-6 text-center">
                <p className="text-xs text-zinc-500 max-w-sm leading-relaxed">
                  Chọn một machine để điều khiển nguồn, cấu hình Wake-on-LAN, duyệt file hoặc mở Terminal.
                </p>
              </div>
            ) : (
              <>
                {/* Machine detail header & power controls */}
                <div className="px-3 py-2.5 border-b border-white/[0.06] bg-agy-surface/40 space-y-2 shrink-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto sm:flex-1">
                      {renamingId === selectedNode.id ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            aria-label="Tên máy"
                            autoFocus
                            onFocus={(e) => e.currentTarget.select()}
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void commitRename();
                              if (e.key === "Escape") {
                                e.preventDefault();
                                setRenamingId(null);
                              }
                            }}
                            className="h-7 px-2 rounded-lg bg-agy-canvas border border-agy-accent/50 text-xs text-zinc-100 outline-none focus:ring-2 focus:ring-agy-accent/40"
                          />
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={savingRename || !renameDraft.trim()}
                            onClick={() => void commitRename()}
                          >
                            Save
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setRenamingId(null)}>
                            Cancel
                          </Button>
                        </div>
                      ) : (
                        <>
                          <span
                            className={cn(
                              "w-2 h-2 rounded-full shrink-0",
                              selectedPowerMeta?.dotClass,
                            )}
                          />
                          <span className="text-sm font-semibold text-zinc-100 truncate">
                            {selectedNode.name}
                          </span>
                          <Button
                            size="icon-xs"
                            title="Rename machine"
                            aria-label="Rename machine"
                            onClick={() => {
                              setRenamingId(selectedNode.id);
                              setRenameDraft(selectedNode.name);
                            }}
                          >
                            <Pencil aria-hidden="true" className="w-3 h-3" />
                          </Button>
                          {selectedPowerMeta && (
                            <span
                              className={cn(
                                "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-mono font-medium shrink-0",
                                selectedPowerMeta.badgeClass,
                              )}
                            >
                              <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                              {selectedPowerMeta.label}
                            </span>
                          )}
                          {wakingNodeId === selectedNode.id && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-mono text-amber-300">
                              <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                              waking…
                            </span>
                          )}
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
                      {onSelectWorkspace && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            onSelectWorkspace(selectedNode.id);
                            onClose();
                          }}
                        >
                          <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
                          <span>Open Workspace</span>
                        </Button>
                      )}
                      {selectedNode.online && (
                        <Button
                          size="sm"
                          variant="subtle"
                          disabled={updatingNode}
                          onClick={() => void triggerAgentUpdate(selectedNode)}
                          title="Self-update sf agent"
                          aria-label="Self-update sf agent"
                        >
                          {updatingNode ? (
                            <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <ArrowUpCircle aria-hidden="true" className="w-3.5 h-3.5" />
                          )}
                          <span className="hidden sm:inline">Update</span>
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="danger"
                        title="Delete machine"
                        aria-label="Delete machine"
                        onClick={(e) => setPendingConfirm({
                          kind: "removeNode", node: selectedNode, trigger: e.currentTarget,
                          message: `Xoá machine "${selectedNode.name}" khỏi ssh-fleet & Token Studio? Toàn bộ project và chat gắn với node này sẽ bị xoá.`,
                          confirmLabel: "Xoá machine",
                        })}
                      >
                        <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Delete</span>
                      </Button>
                    </div>
                  </div>

                  {/* Metadata line: compact on mobile (id/ssh hidden), wraps instead of clipping) */}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-zinc-400">
                    <span className="hidden sm:inline shrink-0 whitespace-nowrap">id: {selectedNode.id}</span>
                    {selectedNode.hostname && (
                      <span className="shrink-0 whitespace-nowrap">host: {selectedNode.hostname}</span>
                    )}
                    {selectedNode.platform && <span className="shrink-0">{selectedNode.platform}</span>}
                    {selectedNode.sshUser && (
                      <span className="hidden sm:inline whitespace-nowrap">
                        ssh: {selectedNode.sshUser}:{selectedNode.sshPort ?? 22}
                      </span>
                    )}
                    {selectedNode.localIps && selectedNode.localIps.length > 0 && (
                      <span className="shrink-0 whitespace-nowrap">
                        ip: {selectedNode.localIps.join(", ")}
                      </span>
                    )}
                    {selectedNode.version && (
                      <span className="shrink-0 whitespace-nowrap">{formatVersion(selectedNode.version)}</span>
                    )}
                    <span className="tabular-nums shrink-0 whitespace-nowrap">seen: {formatTime(selectedNode.lastSeenAt)}</span>
                  </div>

                  {/* Power & WoL control bar */}
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {selectedCanWake && (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={powerBusy}
                        onClick={() => setWakePanelOpen((v) => !v)}
                      >
                        <Zap aria-hidden="true" className="w-3.5 h-3.5" />
                        <span>Wake</span>
                      </Button>
                    )}

                    {selectedNode.online && (
                      <>
                        <Button
                          size="sm"
                          variant={isKeepAwake ? "primary" : "secondary"}
                          disabled={powerBusy}
                          onClick={() =>
                            void runPowerAction(
                              selectedNode,
                              isKeepAwake ? "keep-awake-off" : "keep-awake-on",
                            )
                          }
                        >
                          <Coffee aria-hidden="true" className="w-3.5 h-3.5" />
                          <span>{isKeepAwake ? "Keep-Awake: ON" : "Keep-Awake"}</span>
                        </Button>
                        {!selectedNode.isVps && (
                          <>
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={powerBusy}
                              onClick={() => void runPowerAction(selectedNode, "soft-sleep")}
                            >
                              <Moon aria-hidden="true" className="w-3.5 h-3.5" />
                              <span>Soft Sleep</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={powerBusy}
                              onClick={(e) => runPowerAction(selectedNode, "hard-sleep", { trigger: e.currentTarget })}
                            >
                              <Power aria-hidden="true" className="w-3.5 h-3.5" />
                              <span>Hard Sleep</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              disabled={powerBusy}
                              onClick={(e) => runPowerAction(selectedNode, "poweroff", { trigger: e.currentTarget })}
                            >
                              <PowerOff aria-hidden="true" className="w-3.5 h-3.5" />
                              <span>Power Off</span>
                            </Button>
                          </>
                        )}
                      </>
                    )}

                    {!selectedNode.isVps && (
                      <Button
                        size="sm"
                        variant="subtle"
                        onClick={toggleWolPanel}
                        className="sm:ml-auto"
                      >
                        <Wifi aria-hidden="true" className="w-3.5 h-3.5 text-amber-300" />
                        <span>
                          {selectedNode.wol?.wakeRelayId
                            ? `WoL: ${selectedNode.wol.mac}`
                            : "Bind WoL"}
                        </span>
                      </Button>
                    )}
                  </div>
                  {(pendingConfirm?.kind === "power" || pendingConfirm?.kind === "removeNode") && confirmation}

                  {/* Wake inline confirmation + optional GNOME keyring password */}
                  {wakePanelOpen && selectedCanWake && (
                    <div className="rounded-lg border border-amber-400/25 bg-agy-canvas p-2.5 flex flex-wrap items-center gap-2">
                      <span className="text-[11.5px] text-zinc-300">
                        {selectedNode.powerState === "soft-sleep"
                          ? "Đánh thức khỏi Soft Sleep:"
                          : `Gửi Wake-on-LAN tới ${selectedNode.wol?.mac || selectedNode.name}:`}
                      </span>
                      <input
                        aria-label="Mật khẩu keyring khi đánh thức"
                        type="password"
                        autoComplete="off"
                        value={wakeKeyringPassword}
                        onChange={(e) => setWakeKeyringPassword(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void runPowerAction(selectedNode, "wake", {
                              keyringPassword: wakeKeyringPassword || undefined,
                            });
                          }
                        }}
                        placeholder="GNOME keyring password (tùy chọn, Linux)"
                        className="flex-1 min-w-52 h-8 px-2.5 rounded-lg bg-agy-surface border border-white/[0.09] text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                      />
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={powerBusy}
                        onClick={() =>
                          void runPowerAction(selectedNode, "wake", {
                            keyringPassword: wakeKeyringPassword || undefined,
                          })
                        }
                      >
                        Send Wake
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setWakePanelOpen(false);
                          setWakeKeyringPassword("");
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  )}

                  {/* GNOME keyring unlock bar */}
                  {selectedNode.online &&
                    (selectedNode.keyringLocked === true || Boolean(selectedNode.keyringUnlockError)) && (
                      <div className="rounded-lg border border-amber-400/25 bg-amber-950/25 px-2.5 py-2 flex flex-wrap items-center gap-2">
                        <KeyRound aria-hidden="true" className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                        <span className="text-[11.5px] text-amber-200">
                          Keyring đang khóa
                          {selectedNode.keyringUnlockError
                            ? ` (${selectedNode.keyringUnlockError})`
                            : ""}
                          :
                        </span>
                        <input
                          aria-label="Mật khẩu GNOME keyring"
                          type="password"
                          autoComplete="off"
                          value={unlockPassword}
                          onChange={(e) => setUnlockPassword(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void submitUnlockKeyring();
                          }}
                          placeholder="Mật khẩu GNOME keyring…"
                          className="flex-1 min-w-48 h-8 px-2.5 rounded-lg bg-agy-canvas border border-white/[0.09] text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={unlockBusy || !unlockPassword}
                          onClick={() => void submitUnlockKeyring()}
                        >
                          {unlockBusy ? "Unlocking…" : "Unlock Keyring"}
                        </Button>
                      </div>
                    )}

                  {/* WoL bind panel */}
                  {wolOpen && !selectedNode.isVps && (
                    <div className="rounded-lg border border-white/[0.09] bg-agy-canvas p-2.5 space-y-2">
                      <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                        <div>
                          <label htmlFor={`${wolId}-mac`} className="block text-[10.5px] text-zinc-400 mb-1">MAC Address</label>
                          <input
                            spellCheck={false}
                            id={`${wolId}-mac`}
                            value={wolMac}
                            onChange={(e) => setWolMac(e.target.value)}
                            placeholder="aa:bb:cc:dd:ee:ff"
                            className="w-full h-8 px-2.5 rounded-lg bg-agy-surface border border-white/[0.09] text-xs font-mono text-zinc-100 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                          />
                        </div>
                        <div>
                          <label htmlFor={`${wolId}-ip`} className="block text-[10.5px] text-zinc-400 mb-1">
                            Broadcast IP (optional)
                          </label>
                          <input
                            spellCheck={false}
                            id={`${wolId}-ip`}
                            value={wolBroadcast}
                            onChange={(e) => setWolBroadcast(e.target.value)}
                            placeholder="192.168.1.255"
                            className="w-full h-8 px-2.5 rounded-lg bg-agy-surface border border-white/[0.09] text-xs font-mono text-zinc-100 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                          />
                        </div>
                        <div>
                          <label htmlFor={`${wolId}-port`} className="block text-[10.5px] text-zinc-400 mb-1">UDP Port</label>
                          <input
                            id={`${wolId}-port`}
                            inputMode="numeric"
                            value={wolPort}
                            onChange={(e) => setWolPort(e.target.value)}
                            placeholder="9"
                            className="tabular-nums w-full h-8 px-2.5 rounded-lg bg-agy-surface border border-white/[0.09] text-xs font-mono text-zinc-100 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                          />
                        </div>
                        <div>
                          <label htmlFor={`${wolId}-relay`} className="block text-[10.5px] text-zinc-400 mb-1">
                            ESP32 Wake Relay
                          </label>
                          <div className="relative">
                            <select
                              id={`${wolId}-relay`}
                              value={wolRelayId}
                              onChange={(e) => setWolRelayId(e.target.value)}
                              className="w-full h-8 appearance-none pl-2.5 pr-8 rounded-lg bg-agy-surface border border-white/[0.09] text-xs text-zinc-100 cursor-pointer outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50 [color-scheme:dark]"
                            >
                              <option value="">-- Select relay --</option>
                              {wakeRelays.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.name} ({r.online ? "online" : "offline"})
                                </option>
                              ))}
                            </select>
                            <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                          </div>
                        </div>
                      </div>
                      {selectedNode.macAddrs && selectedNode.macAddrs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 text-[10.5px] text-zinc-400">
                          <span>MAC phát hiện:</span>
                          {selectedNode.macAddrs.map((m) => (
                            <Button
                              key={m}
                              variant="subtle"
                              size="auto"
                              onClick={() => setWolMac(m)}
                              className="px-2 py-0.5 text-[10.5px] font-mono"
                            >
                              {m}
                            </Button>
                          ))}
                        </div>
                      )}
                      <div className="flex items-center justify-end gap-1.5">
                        {selectedNode.wol?.wakeRelayId && (
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={wolSaving}
                            onClick={() => void unbindWolConfig()}
                          >
                            Unbind
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => setWolOpen(false)}>
                          Cancel
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={wolSaving || !wolMac.trim() || !wolRelayId.trim()}
                          onClick={() => void saveWolConfig()}
                        >
                          {wolSaving ? "Saving…" : "Save WoL"}
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Detail sub-tabs */}
                  <div className="flex items-center gap-1 pt-0.5">
                    <Button
                      variant="bare"
                      size="auto"
                      onClick={() => setDetailTab("files")}
                      className={cn(
                        "px-3 py-1 text-xs gap-1.5",
                        detailTab === "files"
                          ? "bg-agy-elevated text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      <Folder aria-hidden="true" className="w-3.5 h-3.5" />
                      <span>Files &amp; Editor</span>
                    </Button>
                    <Button
                      variant="bare"
                      size="auto"
                      onClick={() => setDetailTab("terminal")}
                      className={cn(
                        "px-3 py-1 text-xs gap-1.5",
                        detailTab === "terminal"
                          ? "bg-agy-elevated text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      <Terminal aria-hidden="true" className="w-3.5 h-3.5" />
                      <span>Terminal</span>
                    </Button>
                  </div>
                </div>

                {/* Files & Editor view */}
                {detailTab === "files" ? (
                  <>
                    <div className="h-10 px-2.5 flex items-center gap-1 border-b border-white/[0.06] shrink-0">
                      <div className="flex items-center gap-0.5 min-w-0 flex-1 overflow-x-auto overscroll-contain scrollbar-none text-[11.5px] font-mono">
                        <Button
                          variant="bare"
                          size="auto"
                          className="px-1 py-0.5 text-zinc-300 hover:text-zinc-100"
                          onClick={() => void loadDir(selectedNode.id, "")}
                        >
                          {selectedNode.name}
                        </Button>
                        {crumbs.map((seg, i) => {
                          const target = crumbs.slice(0, i + 1).join("/");
                          return (
                            <span key={target} className="flex items-center gap-0.5 shrink-0">
                              <ChevronRight aria-hidden="true" className="w-3 h-3 text-zinc-500" />
                              <Button
                                variant="bare"
                                size="auto"
                                className="px-1 py-0.5 text-zinc-300 hover:text-zinc-100"
                                onClick={() => void loadDir(selectedNode.id, target)}
                              >
                                {seg}
                              </Button>
                            </span>
                          );
                        })}
                      </div>
                      <Button
                        size="icon-sm"
                        title="Refresh"
                        aria-label="Refresh"
                        onClick={() => void loadDir(selectedNode.id, cwd)}
                      >
                        <RefreshCw aria-hidden="true" className={cn("w-4 h-4", loadingDir && "animate-spin")} />
                      </Button>
                      <Button
                        size="icon-sm"
                        disabled={isDriveListRoot}
                        title={isDriveListRoot ? "Chọn ổ đĩa trước khi tạo file" : "New file"}
                        aria-label="New file"
                        onClick={() => setCreating("file")}
                      >
                        <FilePlus aria-hidden="true" className="w-4 h-4" />
                      </Button>
                      <Button
                        size="icon-sm"
                        disabled={isDriveListRoot}
                        title={isDriveListRoot ? "Chọn ổ đĩa trước khi tạo thư mục" : "New folder"}
                        aria-label="New folder"
                        onClick={() => setCreating("directory")}
                      >
                        <FolderPlus aria-hidden="true" className="w-4 h-4" />
                      </Button>
                    </div>

                    {creating && (
                      <div className="px-2.5 py-2 border-b border-white/[0.06] bg-agy-surface/60 flex items-center gap-2">
                        <span className="text-[11px] text-zinc-500 shrink-0">
                          {creating === "file" ? "File mới:" : "Thư mục mới:"}
                        </span>
                        <input
                          aria-label="Tên file hoặc thư mục mới"
                          spellCheck={false}
                          autoFocus
                          value={newEntryName}
                          onChange={(e) => setNewEntryName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void submitNewEntry();
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setCreating(null);
                            }
                          }}
                          placeholder={cwd ? `${cwd}/…` : "tên…"}
                          className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-agy-canvas border border-white/[0.09] text-xs font-mono text-zinc-100 outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                        />
                        <Button size="sm" variant="secondary" onClick={() => void submitNewEntry()}>
                          Create
                        </Button>
                      </div>
                    )}

                    {/* Two-pane Explorer: folder tree (left) + folder entries (right) */}
                    {pendingConfirm?.kind === "removeEntry" && (
                      <div className="px-2.5 py-2 border-b border-white/[0.06] shrink-0">
                        {confirmation}
                      </div>
                    )}
                    <div
                      className={cn(
                        "flex min-h-0",
                        tabs.length > 0 ? "h-[38%] shrink-0" : "flex-1",
                      )}
                    >
                      {!selectedNode.online ? (
                        <p className="px-3 py-4 text-xs text-zinc-500">
                          Machine đang offline — hãy Wake hoặc khởi động <code>sf agent</code> để duyệt file.
                        </p>
                      ) : (
                        <>
                          {/* Left: folder tree */}
                          <div className="hidden sm:block w-52 lg:w-60 shrink-0 border-r border-white/[0.06] overflow-y-auto overscroll-contain py-1 bg-agy-sidebar/35">
                            {treeCache[""] === undefined ? (
                              <div className="px-3 py-4 text-xs text-zinc-500">
                                {loadingDir ? "Loading…" : "No folders"}
                              </div>
                            ) : (treeCache[""]?.length ?? 0) === 0 ? (
                              <div className="px-3 py-4 text-xs text-zinc-500">No folders</div>
                            ) : (
                              renderFolderTree(selectedNode.id, "", 0)
                            )}
                          </div>

                          {/* Right: children of selected folder */}
                          <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain">
                            {dirError ? (
                              <p className="px-3 py-4 text-xs text-rose-300">{dirError}</p>
                            ) : entries.length === 0 && !loadingDir ? (
                              <p className="px-3 py-4 text-xs text-zinc-500">Thư mục trống.</p>
                            ) : (
                              entries.map((entry) => {
                                const isDrive = /^[A-Za-z]:$/.test(entry.path);
                                return (
                                  <div
                                    key={entry.path}
                                    className="group flex items-center gap-2 px-2.5 hover:bg-white/[0.04] border-b border-white/[0.03]"
                                  >
                                    <button
                                      type="button"
                                      className="flex flex-1 min-w-0 items-center gap-2 py-1.5 text-left tabular-nums"
                                      onClick={() =>
                                        entry.type === "directory"
                                          ? void loadDir(selectedNode.id, entry.path)
                                          : void openFile(entry.path)
                                      }
                                    >
                                      {isDrive ? (
                                        <HardDrive aria-hidden="true" className="w-3.5 h-3.5 text-coastal-300 shrink-0" />
                                      ) : entry.type === "directory" ? (
                                        <Folder aria-hidden="true" className="w-3.5 h-3.5 text-amber-400/70 shrink-0" />
                                      ) : (
                                        <FileCode2 aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                                      )}
                                      <span className="flex-1 min-w-0 truncate text-xs font-mono text-zinc-200">
                                        {entry.name}
                                      </span>
                                      <span className="text-[10px] text-zinc-500 font-mono shrink-0 hidden sm:inline">
                                        {entry.type === "file" ? formatSize(entry.size) : ""}
                                      </span>
                                      <span className="text-[10px] text-zinc-500 font-mono shrink-0 hidden md:inline">
                                        {formatTime(entry.mtimeMs)}
                                      </span>
                                    </button>
                                    {!isDrive && (
                                      <Button
                                        size="icon-xs"
                                        className="opacity-75 sm:opacity-0 sm:group-hover:opacity-100 sm:pointer-coarse:opacity-75 focus-visible:opacity-100 hover:text-rose-300 shrink-0"
                                        title="Delete on remote"
                                        aria-label={`Delete ${entry.name} on remote`}
                                        onClick={(e) => setPendingConfirm({
                                          kind: "removeEntry", trigger: e.currentTarget, nodeId: selectedNode.id, entry,
                                          message: `Xoá ${entry.type === "directory" ? "thư mục (đệ quy)" : "file"} "${entry.path}" trên máy remote?`,
                                          confirmLabel: "Xoá",
                                        })}
                                      >
                                        <Trash2 aria-hidden="true" className="w-3 h-3" />
                                      </Button>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </>
                      )}
                    </div>

                    {/* Code Editor */}
                    {tabs.length > 0 && (
                      <div className="flex-1 min-h-0 border-t border-white/[0.06]">
                        <CodeWorkspace
                          workDir={`node:${selectedNode.name}`}
                          tabs={tabs}
                          activePath={activePath}
                          onSelectTab={setActivePath}
                          onCloseTab={(p) => {
                            setTabs((prev) => prev.filter((t) => t.path !== p));
                            setActivePath((prev) => (prev === p ? null : prev));
                          }}
                          onChangeContent={(p, content) =>
                            setTabs((prev) =>
                              prev.map((t) => (t.path === p ? { ...t, content } : t)),
                            )
                          }
                          onSaveTab={saveTab}
                          onReloadTab={reloadTab}
                        />
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex-1 min-h-0">
                    {selectedNode.online ? (
                      <TerminalDrawer
                        key={selectedNode.id}
                        nodeId={selectedNode.id}
                        remoteDir={cwd}
                        workspaceRoot={`node:${selectedNode.id}:${cwd}`}
                        title={`${selectedNode.name} — ${cwd || "~"}`}
                        visible={topTab === "machines" && detailTab === "terminal"}
                      />
                    ) : (
                      <div className="h-full flex flex-col items-center justify-center p-6 text-center gap-3">
                        <p className="text-xs text-zinc-400">
                          Machine “{selectedNode.name}” đang offline. Wake hoặc bật{" "}
                          <code>sf agent</code> để mở interactive terminal.
                        </p>
                        {selectedCanWake && (
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() => {
                              setWakePanelOpen(true);
                            }}
                          >
                            <Zap aria-hidden="true" className="w-3.5 h-3.5" />
                            <span>Wake Machine</span>
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </ModalShell>

    <ModalShell
      open={open && connectOpen}
      onClose={() => setConnectOpen(false)}
      ariaLabel="Connect New Machine"
      panelClassName="sm:w-[min(680px,94vw)] sm:max-h-[88dvh] bg-agy-canvas border border-white/[0.10] shadow-[0_24px_64px_rgba(0,0,0,0.65)] flex flex-col overflow-hidden"
    >
      <ConnectDevicePanel
        joinInfo={joinInfo}
        releasesAvailable={hub?.releasesAvailable}
        cfCredentialsConfigured={hub?.cfCredentialsConfigured}
        cfClientId={cfClientId}
        cfClientSecret={cfClientSecret}
        omitCfHeaders={omitCfHeaders}
        onCfClientIdChange={setCfClientId}
        onCfClientSecretChange={setCfClientSecret}
        onOmitCfHeadersChange={setOmitCfHeaders}
        issuing={issuingJoin}
        onIssue={issueJoinToken}
        onClose={() => setConnectOpen(false)}
        onToast={onToast}
      />
    </ModalShell>
    </>
  );
}
