import { describeClaudePricing, describeOpenAiCompatPricing } from "@studio/protocol";
import antigravityLogo from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claudeLogo from "@lobehub/icons-static-svg/icons/claude-color.svg";
import chatGptLogo from "@lobehub/icons-static-svg/icons/openai.svg";
import type {
  AgyNodeStatus,
  ClaudeCodeModelOption,
  ClaudeCodeModelPricing,
  ClaudeCodeStatus,
  CodexOpenAiStatus,
  ConcurrencyProviderKey,
  OpenAiCompatModelOption,
  OpenAiCompatStatus,
  ProviderEnabledModels,
  TokenPlanModel,
} from "@studio/protocol";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  GripVertical,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type SettingsResponse } from "../lib/api";
import {
  formatClaudeContextShort,
  getClaudeProviderBadgeStyle,
} from "../lib/claudeCodeUi";
import {
  formatOpenAiCompatContextShort,
  getOpenAiCompatProviderBadgeStyle,
} from "../lib/openaiCompatUi";
import { cn } from "../lib/cn";
import {
  applyEnabledModelOrder,
  collectAgyModels,
  collectClaudeCodeModels,
  collectCodexOpenAiModels,
  collectOpenAiCompatModels,
} from "../lib/defaultModel";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";
import { TabRail } from "./ui/TabRail";

export interface ProviderModelsPickerSectionProps {
  settings: SettingsResponse | null;
  onSettingsChange: (updater: (prev: SettingsResponse | null) => SettingsResponse | null) => void;
  models: TokenPlanModel[];
  nightDiscountActive: boolean;
  onRefreshModels?: () => Promise<void>;
  claudeCodeStatus?: ClaudeCodeStatus | null;
  claudeCodeLoading?: boolean;
  onRefreshClaudeCode?: (force?: boolean) => void;
  onClaudeCodeStatusChange?: (status: ClaudeCodeStatus) => void;
  openAiCompatStatus?: OpenAiCompatStatus | null;
  openAiCompatLoading?: boolean;
  onRefreshOpenAiCompat?: (force?: boolean) => void;
  onOpenAiCompatStatusChange?: (status: OpenAiCompatStatus) => void;
  agyStatus?: AgyNodeStatus | null;
  agyStatusLoading?: boolean;
  onRefreshAgyStatus?: (force?: boolean) => void;
  codexOpenAiStatus?: CodexOpenAiStatus | null;
  codexOpenAiStatusLoading?: boolean;
  onRefreshCodexOpenAiStatus?: (force?: boolean) => void;
  onSaved: () => Promise<void>;
  onToast: NotifyFn;
}

interface PickerModelItem {
  id: string;
  label: string;
  searchText: string;
  contextShort?: string;
  pricingShort?: string;
  tier?: string;
  nightDiscountPercent?: number;
}

interface DragPayload {
  id: string;
  from: "left" | "right";
}

interface DropIndicator {
  targetId: string;
  position: "before" | "after";
}

const PROVIDER_TABS: Array<{
  key: ConcurrencyProviderKey;
  label: string;
  logo: string;
  logoClassName?: string;
}> = [
  { key: "claude-code", label: "Anthropic Compat", logo: claudeLogo },
  { key: "agy-acp", label: "Antigravity", logo: antigravityLogo },
  { key: "codex-openai", label: "Codex", logo: chatGptLogo },
  { key: "codex", label: "OpenAI Compat", logo: chatGptLogo, logoClassName: "text-emerald-300" },
];

function ProviderLogo({ src, className }: { src: string; className?: string }) {
  if (src === chatGptLogo) {
    const hasCustomTextColor = Boolean(className && /\btext-/.test(className));
    return (
      <span
        aria-hidden="true"
        className={cn("inline-block bg-current", !hasCustomTextColor && "text-zinc-100", className)}
        style={{
          mask: `url("${src}") center / contain no-repeat`,
          WebkitMask: `url("${src}") center / contain no-repeat`,
        }}
      />
    );
  }
  return <img src={src} alt="" className={className} />;
}

function toClaudePickerItems(list: ClaudeCodeModelOption[]): PickerModelItem[] {
  return list.map((m) => ({
    id: m.id,
    label: m.label,
    searchText: `${m.label} ${m.id}`.toLowerCase(),
    contextShort: formatClaudeContextShort(m.contextWindow),
    pricingShort: formatCompactPricing(m.pricing),
  }));
}

function toOpenAiCompatPickerItems(list: OpenAiCompatModelOption[]): PickerModelItem[] {
  return list.map((m) => ({
    id: m.id,
    label: m.label,
    searchText: `${m.label} ${m.id} ${m.vendor ?? ""}`.toLowerCase(),
    contextShort: formatOpenAiCompatContextShort(m.contextWindow),
    pricingShort: describeOpenAiCompatPricing(m.pricing)?.full ?? undefined,
    tier: m.tier,
    nightDiscountPercent: m.nightDiscountPercent,
  }));
}

function formatCompactPricing(pricing?: ClaudeCodeModelPricing): string | undefined {
  return describeClaudePricing(pricing)?.full ?? undefined;
}

const EMPTY_DIRTY: Record<ConcurrencyProviderKey, boolean> = {
  "claude-code": false,
  "agy-acp": false,
  "codex-openai": false,
  codex: false,
};

const EMPTY_IDS: Record<ConcurrencyProviderKey, string[]> = {
  "claude-code": [],
  "agy-acp": [],
  "codex-openai": [],
  codex: [],
};

export function ProviderModelsPickerSection({
  settings,
  onSettingsChange,
  models,
  nightDiscountActive,
  onRefreshModels,
  claudeCodeStatus = null,
  claudeCodeLoading = false,
  onRefreshClaudeCode,
  onClaudeCodeStatusChange,
  openAiCompatStatus = null,
  openAiCompatLoading = false,
  onRefreshOpenAiCompat,
  onOpenAiCompatStatusChange,
  agyStatus = null,
  agyStatusLoading = false,
  onRefreshAgyStatus,
  codexOpenAiStatus = null,
  codexOpenAiStatusLoading = false,
  onRefreshCodexOpenAiStatus,
  onSaved,
  onToast,
}: ProviderModelsPickerSectionProps) {
  const [activeProvider, setActiveProvider] = useState<ConcurrencyProviderKey>("claude-code");
  const claudeProfiles = claudeCodeStatus?.profiles ?? [];
  const hasClaudeProfiles = claudeProfiles.length > 0;
  const claudeDefaultProfileId =
    claudeProfiles.find((p) => p.id === claudeCodeStatus?.defaultProfileId)?.id ??
    claudeProfiles.find((p) => p.isDefault)?.id ??
    null;
  const [selectedClaudeProfileId, setSelectedClaudeProfileId] = useState<string | null>(
    () =>
      claudeCodeStatus?.defaultProfileId ??
      claudeCodeStatus?.profileId ??
      claudeCodeStatus?.profiles?.[0]?.id ??
      null,
  );
  const [draftIdsByProvider, setDraftIdsByProvider] =
    useState<Record<ConcurrencyProviderKey, string[]>>(EMPTY_IDS);
  const [dirtyByProvider, setDirtyByProvider] =
    useState<Record<ConcurrencyProviderKey, boolean>>(EMPTY_DIRTY);
  const [claudeDraftIdsByProfile, setClaudeDraftIdsByProfile] = useState<
    Record<string, string[]>
  >({});
  const [claudeDirtyByProfile, setClaudeDirtyByProfile] = useState<Record<string, boolean>>({});
  const openAiCompatProfiles = openAiCompatStatus?.profiles ?? [];
  const hasOpenAiCompatProfiles = openAiCompatProfiles.length > 0;
  const openAiCompatDefaultProfileId =
    openAiCompatProfiles.find((p) => p.id === openAiCompatStatus?.defaultProfileId)?.id ??
    openAiCompatProfiles.find((p) => p.isDefault)?.id ??
    null;
  const [selectedOpenAiCompatProfileId, setSelectedOpenAiCompatProfileId] = useState<string | null>(
    () =>
      openAiCompatStatus?.defaultProfileId ??
      openAiCompatStatus?.profileId ??
      openAiCompatStatus?.profiles?.[0]?.id ??
      null,
  );
  const [openAiCompatDraftIdsByProfile, setOpenAiCompatDraftIdsByProfile] = useState<
    Record<string, string[]>
  >({});
  const [openAiCompatDirtyByProfile, setOpenAiCompatDirtyByProfile] = useState<
    Record<string, boolean>
  >({});
  const [leftSearch, setLeftSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [syncingProvider, setSyncingProvider] = useState<ConcurrencyProviderKey | null>(null);
  const [settingDefaultClaudeId, setSettingDefaultClaudeId] = useState<string | null>(null);
  const [settingDefaultOpenAiCompatId, setSettingDefaultOpenAiCompatId] = useState<string | null>(
    null,
  );
  const settingDefaultClaudeRef = useRef(false);
  const settingDefaultOpenAiCompatRef = useRef(false);

  const dragRef = useRef<DragPayload | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null);
  const [overZone, setOverZone] = useState<"left" | "right" | null>(null);

  useEffect(() => {
    if (claudeProfiles.length === 0) {
      if (selectedClaudeProfileId !== null) setSelectedClaudeProfileId(null);
      return;
    }
    if (!claudeProfiles.some((p) => p.id === selectedClaudeProfileId)) {
      setSelectedClaudeProfileId(
        claudeCodeStatus?.defaultProfileId ??
          claudeCodeStatus?.profileId ??
          claudeProfiles[0]!.id,
      );
    }
  }, [
    claudeProfiles,
    selectedClaudeProfileId,
    claudeCodeStatus?.defaultProfileId,
    claudeCodeStatus?.profileId,
  ]);

  const activeClaudeProfile = useMemo(
    () =>
      claudeProfiles.find((p) => p.id === selectedClaudeProfileId) ??
      claudeProfiles.find((p) => p.isDefault) ??
      claudeProfiles[0] ??
      null,
    [claudeProfiles, selectedClaudeProfileId],
  );

  useEffect(() => {
    if (openAiCompatProfiles.length === 0) {
      if (selectedOpenAiCompatProfileId !== null) setSelectedOpenAiCompatProfileId(null);
      return;
    }
    if (!openAiCompatProfiles.some((p) => p.id === selectedOpenAiCompatProfileId)) {
      setSelectedOpenAiCompatProfileId(
        openAiCompatStatus?.defaultProfileId ??
          openAiCompatStatus?.profileId ??
          openAiCompatProfiles[0]!.id,
      );
    }
  }, [
    openAiCompatProfiles,
    selectedOpenAiCompatProfileId,
    openAiCompatStatus?.defaultProfileId,
    openAiCompatStatus?.profileId,
  ]);

  const activeOpenAiCompatProfile = useMemo(
    () =>
      openAiCompatProfiles.find((p) => p.id === selectedOpenAiCompatProfileId) ??
      openAiCompatProfiles.find((p) => p.isDefault) ??
      openAiCompatProfiles[0] ??
      null,
    [openAiCompatProfiles, selectedOpenAiCompatProfileId],
  );

  const claudeItemsByProfileId = useMemo<Record<string, PickerModelItem[]>>(() => {
    const out: Record<string, PickerModelItem[]> = {};
    for (const p of claudeProfiles) {
      out[p.id] = toClaudePickerItems(p.models ?? []);
    }
    return out;
  }, [claudeProfiles]);

  const openAiCompatItemsByProfileId = useMemo<Record<string, PickerModelItem[]>>(() => {
    const out: Record<string, PickerModelItem[]> = {};
    for (const p of openAiCompatProfiles) {
      out[p.id] = toOpenAiCompatPickerItems(p.models ?? []);
    }
    return out;
  }, [openAiCompatProfiles]);

  const allItemsByProvider = useMemo<Record<ConcurrencyProviderKey, PickerModelItem[]>>(() => {
    const claudeItems: PickerModelItem[] = activeClaudeProfile
      ? (claudeItemsByProfileId[activeClaudeProfile.id] ?? [])
      : toClaudePickerItems(collectClaudeCodeModels(claudeCodeStatus));

    const agyItems: PickerModelItem[] = collectAgyModels(agyStatus).map((m) => ({
      id: m.id,
      label: m.label,
      searchText: `${m.label} ${m.id}`.toLowerCase(),
    }));

    const codexOpenAiItems: PickerModelItem[] = collectCodexOpenAiModels(codexOpenAiStatus).map(
      (m) => ({
        id: m.id,
        label: m.label,
        searchText: `${m.label} ${m.id}`.toLowerCase(),
      }),
    );

    const compatCollected = collectOpenAiCompatModels(openAiCompatStatus);
    const tokenPlanItems: PickerModelItem[] = activeOpenAiCompatProfile
      ? (openAiCompatItemsByProfileId[activeOpenAiCompatProfile.id] ?? [])
      : compatCollected.length > 0
        ? toOpenAiCompatPickerItems(compatCollected)
        : models.map((m) => ({
            id: m.id,
            label: m.label,
            searchText: `${m.label} ${m.id} ${m.vendor}`.toLowerCase(),
            tier: m.tier,
            nightDiscountPercent: m.nightDiscountPercent,
          }));

    return {
      "claude-code": claudeItems,
      "agy-acp": agyItems,
      "codex-openai": codexOpenAiItems,
      codex: tokenPlanItems,
    };
  }, [
    activeClaudeProfile,
    claudeItemsByProfileId,
    claudeCodeStatus,
    activeOpenAiCompatProfile,
    openAiCompatItemsByProfileId,
    openAiCompatStatus,
    agyStatus,
    codexOpenAiStatus,
    models,
  ]);

  // Keep untouched providers & Claude/OpenAI Compat profiles synced with server settings & live catalogs
  useEffect(() => {
    setDraftIdsByProvider((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const { key } of PROVIDER_TABS) {
        if (key === "claude-code" && hasClaudeProfiles) continue;
        if (key === "codex" && hasOpenAiCompatProfiles) continue;
        if (dirtyByProvider[key]) continue;
        const allItems = allItemsByProvider[key];
        const savedIds =
          settings?.enabledModelsByProvider?.[key] ??
          (key === "codex" ? settings?.enabledModels : null);
        const resolvedIds =
          savedIds == null
            ? allItems.map((m) => m.id)
            : applyEnabledModelOrder(allItems, savedIds).map((m) => m.id);
        const prevIds = prev[key];
        if (
          prevIds.length !== resolvedIds.length ||
          prevIds.some((id, i) => id !== resolvedIds[i])
        ) {
          next[key] = resolvedIds;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [settings, allItemsByProvider, dirtyByProvider, hasClaudeProfiles, hasOpenAiCompatProfiles]);

  useEffect(() => {
    if (!hasClaudeProfiles) return;
    const validProfileIds = new Set(claudeProfiles.map((p) => p.id));
    setClaudeDirtyByProfile((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [id, val] of Object.entries(prev)) {
        if (validProfileIds.has(id)) next[id] = val;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setClaudeDraftIdsByProfile((prev) => {
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const [id, list] of Object.entries(prev)) {
        if (validProfileIds.has(id)) next[id] = list;
        else changed = true;
      }
      for (const p of claudeProfiles) {
        if (claudeDirtyByProfile[p.id]) continue;
        const items = claudeItemsByProfileId[p.id] ?? [];
        const validSet = new Set(items.map((m) => m.id));
        const resolvedIds =
          p.enabledModels == null
            ? items.map((m) => m.id)
            : Array.from(new Set(p.enabledModels.filter((id) => validSet.has(id))));
        const prevIds = next[p.id] ?? [];
        if (
          !(p.id in next) ||
          prevIds.length !== resolvedIds.length ||
          prevIds.some((id, i) => id !== resolvedIds[i])
        ) {
          next[p.id] = resolvedIds;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [hasClaudeProfiles, claudeProfiles, claudeItemsByProfileId, claudeDirtyByProfile]);

  useEffect(() => {
    if (!hasOpenAiCompatProfiles) return;
    const validProfileIds = new Set(openAiCompatProfiles.map((p) => p.id));
    setOpenAiCompatDirtyByProfile((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [id, val] of Object.entries(prev)) {
        if (validProfileIds.has(id)) next[id] = val;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setOpenAiCompatDraftIdsByProfile((prev) => {
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const [id, list] of Object.entries(prev)) {
        if (validProfileIds.has(id)) next[id] = list;
        else changed = true;
      }
      for (const p of openAiCompatProfiles) {
        if (openAiCompatDirtyByProfile[p.id]) continue;
        const items = openAiCompatItemsByProfileId[p.id] ?? [];
        const validSet = new Set(items.map((m) => m.id));
        const resolvedIds =
          p.enabledModels == null
            ? items.map((m) => m.id)
            : Array.from(new Set(p.enabledModels.filter((id) => validSet.has(id))));
        const prevIds = next[p.id] ?? [];
        if (
          !(p.id in next) ||
          prevIds.length !== resolvedIds.length ||
          prevIds.some((id, i) => id !== resolvedIds[i])
        ) {
          next[p.id] = resolvedIds;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [
    hasOpenAiCompatProfiles,
    openAiCompatProfiles,
    openAiCompatItemsByProfileId,
    openAiCompatDirtyByProfile,
  ]);

  const activeItems =
    activeProvider === "claude-code" && activeClaudeProfile
      ? (claudeItemsByProfileId[activeClaudeProfile.id] ?? [])
      : activeProvider === "codex" && activeOpenAiCompatProfile
        ? (openAiCompatItemsByProfileId[activeOpenAiCompatProfile.id] ?? [])
        : allItemsByProvider[activeProvider];
  const activeDraftIds =
    activeProvider === "claude-code" && activeClaudeProfile
      ? (claudeDraftIdsByProfile[activeClaudeProfile.id] ?? [])
      : activeProvider === "codex" && activeOpenAiCompatProfile
        ? (openAiCompatDraftIdsByProfile[activeOpenAiCompatProfile.id] ?? [])
        : draftIdsByProvider[activeProvider];

  const activeById = useMemo(
    () => new Map(activeItems.map((m) => [m.id, m])),
    [activeItems],
  );
  const selectedSet = useMemo(() => new Set(activeDraftIds), [activeDraftIds]);

  const selectedModels = useMemo(
    () =>
      activeDraftIds
        .map((id) => activeById.get(id))
        .filter((m): m is PickerModelItem => Boolean(m)),
    [activeDraftIds, activeById],
  );

  const availableModels = useMemo(() => {
    const q = leftSearch.trim().toLowerCase();
    return activeItems.filter((m) => {
      if (selectedSet.has(m.id)) return false;
      if (!q) return true;
      return m.searchText.includes(q);
    });
  }, [activeItems, selectedSet, leftSearch]);

  const isClaudeTabDirty = hasClaudeProfiles
    ? claudeProfiles.some((p) => Boolean(claudeDirtyByProfile[p.id]))
    : dirtyByProvider["claude-code"];

  const isOpenAiCompatTabDirty = hasOpenAiCompatProfiles
    ? openAiCompatProfiles.some((p) => Boolean(openAiCompatDirtyByProfile[p.id]))
    : dirtyByProvider.codex;

  const dirtyCount = useMemo(
    () =>
      PROVIDER_TABS.filter((t) =>
        t.key === "claude-code"
          ? isClaudeTabDirty
          : t.key === "codex"
            ? isOpenAiCompatTabDirty
            : dirtyByProvider[t.key],
      ).length,
    [dirtyByProvider, isClaudeTabDirty, isOpenAiCompatTabDirty],
  );
  const isAnyDirty = dirtyCount > 0;

  const setActiveSelection = (updater: (prev: string[]) => string[]) => {
    if (activeProvider === "claude-code" && activeClaudeProfile) {
      const targetProfileId = activeClaudeProfile.id;
      setClaudeDraftIdsByProfile((prev) => ({
        ...prev,
        [targetProfileId]: updater(prev[targetProfileId] ?? []),
      }));
      setClaudeDirtyByProfile((prev) =>
        prev[targetProfileId] ? prev : { ...prev, [targetProfileId]: true },
      );
      return;
    }
    if (activeProvider === "codex" && activeOpenAiCompatProfile) {
      const targetProfileId = activeOpenAiCompatProfile.id;
      setOpenAiCompatDraftIdsByProfile((prev) => ({
        ...prev,
        [targetProfileId]: updater(prev[targetProfileId] ?? []),
      }));
      setOpenAiCompatDirtyByProfile((prev) =>
        prev[targetProfileId] ? prev : { ...prev, [targetProfileId]: true },
      );
      return;
    }
    setDraftIdsByProvider((prev) => ({
      ...prev,
      [activeProvider]: updater(prev[activeProvider]),
    }));
    setDirtyByProvider((prev) =>
      prev[activeProvider] ? prev : { ...prev, [activeProvider]: true },
    );
  };

  const addModelAt = (id: string, targetId?: string, position: "before" | "after" = "after") => {
    setActiveSelection((prev) => {
      const next = prev.filter((item) => item !== id);
      if (!targetId) {
        next.push(id);
        return next;
      }
      const targetIdx = next.indexOf(targetId);
      if (targetIdx === -1) {
        next.push(id);
        return next;
      }
      const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
      next.splice(insertIdx, 0, id);
      return next;
    });
  };

  const removeModel = (id: string) => {
    setActiveSelection((prev) => prev.filter((item) => item !== id));
  };

  const nudgeModel = (id: string, delta: -1 | 1) => {
    setActiveSelection((prev) => {
      const idx = prev.indexOf(id);
      if (idx === -1) return prev;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved!);
      return copy;
    });
  };

  const clearDragState = () => {
    dragRef.current = null;
    setDraggingId(null);
    setDropIndicator(null);
    setOverZone(null);
  };

  const handleSetDefaultClaudeProfile = async (profileId: string) => {
    if (settingDefaultClaudeRef.current) return;
    settingDefaultClaudeRef.current = true;
    const target = claudeProfiles.find((p) => p.id === profileId);
    setSettingDefaultClaudeId(profileId);
    let nextStatus: ClaudeCodeStatus | null = null;
    try {
      const res = await api.setDefaultClaudeCodeProfile({ profileId });
      nextStatus = res.status;
    } catch (err) {
      settingDefaultClaudeRef.current = false;
      setSettingDefaultClaudeId(null);
      onToast(
        err instanceof Error ? err.message : "Không đổi được profile mặc định.",
        "error",
      );
      return;
    }
    if (nextStatus) onClaudeCodeStatusChange?.(nextStatus);
    setSelectedClaudeProfileId(profileId);
    setLeftSearch("");
    const label =
      nextStatus?.profiles?.find((p) => p.id === profileId)?.label ??
      target?.label ??
      profileId;
    onToast(`Đã đặt "${label}" làm profile mặc định cho Anthropic Compat.`, "success");
    try {
      await onSaved();
    } catch {
      onToast("Đã đổi profile mặc định nhưng chưa làm mới được dữ liệu.", "warning");
    } finally {
      settingDefaultClaudeRef.current = false;
      setSettingDefaultClaudeId(null);
    }
  };

  const handleSetDefaultOpenAiCompatProfile = async (profileId: string) => {
    if (settingDefaultOpenAiCompatRef.current) return;
    settingDefaultOpenAiCompatRef.current = true;
    const target = openAiCompatProfiles.find((p) => p.id === profileId);
    setSettingDefaultOpenAiCompatId(profileId);
    let nextStatus: OpenAiCompatStatus | null = null;
    try {
      const res = await api.setDefaultOpenAiCompatProfile({ profileId });
      nextStatus = res.status;
    } catch (err) {
      settingDefaultOpenAiCompatRef.current = false;
      setSettingDefaultOpenAiCompatId(null);
      onToast(
        err instanceof Error ? err.message : "Không đặt được profile mặc định.",
        "error",
      );
      return;
    }
    if (nextStatus) onOpenAiCompatStatusChange?.(nextStatus);
    setSelectedOpenAiCompatProfileId(profileId);
    setLeftSearch("");
    const label =
      nextStatus?.profiles?.find((p) => p.id === profileId)?.label ??
      target?.label ??
      profileId;
    onToast(`Đã đặt "${label}" làm profile mặc định cho OpenAI Compat.`, "success");
    try {
      await onSaved();
    } catch {
      onToast("Đã đổi profile mặc định nhưng chưa làm mới được dữ liệu.", "warning");
    } finally {
      settingDefaultOpenAiCompatRef.current = false;
      setSettingDefaultOpenAiCompatId(null);
    }
  };

  const handleSyncActiveProvider = async () => {
    if (syncingProvider) return;
    setSyncingProvider(activeProvider);
    try {
      if (activeProvider === "codex") {
        if (
          activeOpenAiCompatProfile &&
          activeOpenAiCompatProfile.configured &&
          activeOpenAiCompatProfile.capabilities?.modelsApi !== false
        ) {
          const synced = await api.syncOpenAiCompatProfileModels(activeOpenAiCompatProfile.id);
          onOpenAiCompatStatusChange?.(synced.status);
          await onSaved();
          const pricedNote =
            typeof synced.pricedModelsCount === "number" && synced.pricedModelsCount > 0
              ? ` (${synced.pricedModelsCount} model có giá${synced.pricingSourceLabel ? ` từ ${synced.pricingSourceLabel}` : ""})`
              : "";
          onToast(
            `Đã đồng bộ ${synced.fetchedCount} model cho ${activeOpenAiCompatProfile.label}${pricedNote}.`,
            "success",
          );
          return;
        }
        await Promise.resolve(onRefreshOpenAiCompat?.(true));
        await onRefreshModels?.();
      } else if (activeProvider === "claude-code") {
        if (
          activeClaudeProfile &&
          activeClaudeProfile.configured &&
          activeClaudeProfile.capabilities?.modelsApi !== false
        ) {
          const synced = await api.syncClaudeCodeProfileModels(activeClaudeProfile.id);
          onClaudeCodeStatusChange?.(synced.status);
          await onSaved();
          const pricedNote =
            typeof synced.pricedModelsCount === "number" && synced.pricedModelsCount > 0
              ? ` (${synced.pricedModelsCount} model có giá${synced.pricingSourceLabel ? ` từ ${synced.pricingSourceLabel}` : ""})`
              : "";
          onToast(
            `Đã đồng bộ ${synced.fetchedCount} model cho ${activeClaudeProfile.label}${pricedNote}.`,
            "success",
          );
          return;
        }
        await Promise.resolve(onRefreshClaudeCode?.(true));
      } else if (activeProvider === "agy-acp") {
        await Promise.resolve(onRefreshAgyStatus?.(true));
      } else if (activeProvider === "codex-openai") {
        await Promise.resolve(onRefreshCodexOpenAiStatus?.(true));
      }
      const tabLabel = PROVIDER_TABS.find((t) => t.key === activeProvider)?.label ?? activeProvider;
      onToast(`Đã đồng bộ danh sách model từ ${tabLabel}.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không đồng bộ được danh sách model", "error");
    } finally {
      setSyncingProvider(null);
    }
  };

  const handleSaveVisibleModels = async () => {
    if (!isAnyDirty || saving) return;

    const claudeUpdates: Array<{ profileId: string; enabledModels: string[] | null }> = [];
    if (hasClaudeProfiles) {
      for (const p of claudeProfiles) {
        if (!claudeDirtyByProfile[p.id]) continue;
        const catalog = claudeItemsByProfileId[p.id] ?? [];
        const validIds = new Set(catalog.map((m) => m.id));
        const chosen = (claudeDraftIdsByProfile[p.id] ?? []).filter((id) => validIds.has(id));
        if (catalog.length > 0 && chosen.length === 0) {
          setActiveProvider("claude-code");
          setSelectedClaudeProfileId(p.id);
          onToast(
            `Chọn ít nhất 1 model cho ${p.label} hoặc bấm All trước khi lưu.`,
            "warning",
          );
          return;
        }
        const isDefaultAllOrder =
          chosen.length === catalog.length &&
          catalog.every((m, idx) => chosen[idx] === m.id);
        claudeUpdates.push({
          profileId: p.id,
          enabledModels: isDefaultAllOrder ? null : chosen,
        });
      }
    }

    const openAiCompatUpdates: Array<{ profileId: string; enabledModels: string[] | null }> = [];
    if (hasOpenAiCompatProfiles) {
      for (const p of openAiCompatProfiles) {
        if (!openAiCompatDirtyByProfile[p.id]) continue;
        const catalog = openAiCompatItemsByProfileId[p.id] ?? [];
        const validIds = new Set(catalog.map((m) => m.id));
        const chosen = (openAiCompatDraftIdsByProfile[p.id] ?? []).filter((id) => validIds.has(id));
        if (catalog.length > 0 && chosen.length === 0) {
          setActiveProvider("codex");
          setSelectedOpenAiCompatProfileId(p.id);
          onToast(
            `Chọn ít nhất 1 model cho ${p.label} hoặc bấm All trước khi lưu.`,
            "warning",
          );
          return;
        }
        const isDefaultAllOrder =
          chosen.length === catalog.length &&
          catalog.every((m, idx) => chosen[idx] === m.id);
        openAiCompatUpdates.push({
          profileId: p.id,
          enabledModels: isDefaultAllOrder ? null : chosen,
        });
      }
    }

    const patch: ProviderEnabledModels = {};
    const savedKeys: ConcurrencyProviderKey[] = [];

    for (const { key, label } of PROVIDER_TABS) {
      if (key === "claude-code" && hasClaudeProfiles) continue;
      if (key === "codex" && hasOpenAiCompatProfiles) continue;
      if (!dirtyByProvider[key]) continue;
      const catalog = allItemsByProvider[key];
      const validIds = new Set(catalog.map((m) => m.id));
      const chosen = draftIdsByProvider[key].filter((id) => validIds.has(id));
      if (catalog.length > 0 && chosen.length === 0) {
        setActiveProvider(key);
        onToast(
          `Chọn ít nhất 1 model cho ${label} hoặc bấm All trước khi lưu.`,
          "warning",
        );
        return;
      }
      const isDefaultAllOrder =
        chosen.length === catalog.length &&
        catalog.every((m, idx) => chosen[idx] === m.id);
      patch[key] = isDefaultAllOrder ? null : chosen;
      savedKeys.push(key);
    }

    if (claudeUpdates.length === 0 && openAiCompatUpdates.length === 0 && savedKeys.length === 0) return;

    setSaving(true);
    try {
      if (claudeUpdates.length > 0) {
        let latestStatus: ClaudeCodeStatus | null = null;
        for (const item of claudeUpdates) {
          const res = await api.updateClaudeCodeProfile(item.profileId, {
            enabledModels: item.enabledModels,
          });
          latestStatus = res.status;
          setClaudeDirtyByProfile((prev) => ({ ...prev, [item.profileId]: false }));
        }
        if (latestStatus) {
          onClaudeCodeStatusChange?.(latestStatus);
        }
      }

      if (openAiCompatUpdates.length > 0) {
        let latestStatus: OpenAiCompatStatus | null = null;
        for (const item of openAiCompatUpdates) {
          const res = await api.updateOpenAiCompatProfile(item.profileId, {
            enabledModels: item.enabledModels,
          });
          latestStatus = res.status;
          setOpenAiCompatDirtyByProfile((prev) => ({ ...prev, [item.profileId]: false }));
        }
        if (latestStatus) {
          onOpenAiCompatStatusChange?.(latestStatus);
        }
      }

      if (savedKeys.length > 0) {
        const updated = await api.updateSettings({ enabledModelsByProvider: patch });
        onSettingsChange((prev) =>
          prev
            ? {
                ...prev,
                enabledModels:
                  updated.enabledModels !== undefined ? updated.enabledModels : prev.enabledModels,
                enabledModelsByProvider:
                  updated.enabledModelsByProvider ?? prev.enabledModelsByProvider,
              }
            : prev,
        );
        setDirtyByProvider((prev) => {
          const next = { ...prev };
          for (const k of savedKeys) next[k] = false;
          return next;
        });
      }

      await onSaved();
      onToast("Đã lưu danh sách model hiển thị trong Chat.", "success");
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : "Không lưu được danh sách model hiển thị",
        "error",
      );
    } finally {
      setSaving(false);
    }
  };

  const activeSyncLoading =
    syncingProvider === activeProvider ||
    (activeProvider === "claude-code" && claudeCodeLoading) ||
    (activeProvider === "codex" && openAiCompatLoading) ||
    (activeProvider === "agy-acp" && agyStatusLoading) ||
    (activeProvider === "codex-openai" && codexOpenAiStatusLoading);

  const renderRowBadges = (m: PickerModelItem) => (
    <>
      {m.contextShort && (
        <span className="px-1.5 py-0.5 rounded-full text-[10px] font-mono bg-zinc-700 text-zinc-100 shrink-0">
          {m.contextShort}
        </span>
      )}
      {m.tier && (
        <span className="px-1.5 py-0.5 rounded-full text-[10px] font-mono bg-zinc-700 text-zinc-100 shrink-0">
          {m.tier}
        </span>
      )}
      {nightDiscountActive && m.nightDiscountPercent && (
        <span className="px-1.5 py-0.5 rounded-full text-[10px] font-mono bg-amber-400 text-zinc-950 font-medium shrink-0">
          -{m.nightDiscountPercent}%
        </span>
      )}
    </>
  );

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            Models hiển thị trong Chat
          </div>
          {isAnyDirty && (
            <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium">
              Chưa lưu
            </span>
          )}
        </div>
        <Button
          variant="primary"
          size="sm"
          disabled={!isAnyDirty || saving}
          onClick={() => void handleSaveVisibleModels()}
          className="gap-1.5"
        >
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
          <span>{saving ? "Đang lưu..." : "Lưu danh sách model"}</span>
        </Button>
      </div>

      <div className="rounded-xl bg-agy-surface/70 border border-white/[0.08] p-3.5 space-y-3">
        {/* Provider slider */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1 rounded-lg bg-agy-code/80 border border-white/[0.07] overflow-hidden">
            <TabRail
              ariaLabel="Chọn provider để lọc model"
              role="tablist"
              centerKey={activeProvider}
              fadeFrom="from-agy-surface"
              indicatorClassName="rounded-md bg-white/[0.10]"
              className="gap-1 p-1"
            >
              {PROVIDER_TABS.map((t) => {
                const isSelected = activeProvider === t.key;
                const isClaudeMulti = t.key === "claude-code" && hasClaudeProfiles;
                const isOpenAiCompatMulti = t.key === "codex" && hasOpenAiCompatProfiles;
                const tabItems =
                  isClaudeMulti && activeClaudeProfile
                    ? (claudeItemsByProfileId[activeClaudeProfile.id] ?? [])
                    : isOpenAiCompatMulti && activeOpenAiCompatProfile
                      ? (openAiCompatItemsByProfileId[activeOpenAiCompatProfile.id] ?? [])
                      : allItemsByProvider[t.key];
                const total = tabItems.length;
                const validSet = new Set(tabItems.map((m) => m.id));
                const tabDraftIds =
                  isClaudeMulti && activeClaudeProfile
                    ? (claudeDraftIdsByProfile[activeClaudeProfile.id] ?? [])
                    : isOpenAiCompatMulti && activeOpenAiCompatProfile
                      ? (openAiCompatDraftIdsByProfile[activeOpenAiCompatProfile.id] ?? [])
                      : draftIdsByProvider[t.key];
                const chosenCount = tabDraftIds.filter((id) => validSet.has(id)).length;
                const isTabDirty =
                  t.key === "claude-code"
                    ? isClaudeTabDirty
                    : t.key === "codex"
                      ? isOpenAiCompatTabDirty
                      : dirtyByProvider[t.key];
                return (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => {
                      setActiveProvider(t.key);
                      setLeftSearch("");
                    }}
                    className={cn(
                      "shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors",
                      isSelected
                        ? "text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.04]",
                    )}
                  >
                    <ProviderLogo src={t.logo} className={cn("w-3.5 h-3.5 shrink-0", t.logoClassName)} />
                    <span>{t.label}</span>
                    <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono">
                      {chosenCount}/{total}
                    </span>
                    {isTabDirty && (
                      <span
                        title="Có thay đổi chưa lưu"
                        className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
                      />
                    )}
                  </button>
                );
              })}
            </TabRail>
          </div>
        </div>

        {/* Per-profile pills for Claude Code */}
        {activeProvider === "claude-code" && hasClaudeProfiles && (
          <div className="flex flex-wrap items-center gap-1.5 pb-1 border-b border-white/[0.05]">
            <span className="text-[10.5px] font-medium text-zinc-400 mr-1">Profile:</span>
            {claudeProfiles.map((p) => {
              const active = p.id === activeClaudeProfile?.id;
              const isDefault = p.id === claudeDefaultProfileId;
              const items = claudeItemsByProfileId[p.id] ?? [];
              const validSet = new Set(items.map((m) => m.id));
              const chosen = (claudeDraftIdsByProfile[p.id] ?? []).filter((id) =>
                validSet.has(id),
              ).length;
              const settingDefault = settingDefaultClaudeId === p.id;
              return (
                <div
                  key={p.id}
                  className={cn(
                    "inline-flex items-stretch rounded-lg border overflow-hidden text-[11px] font-medium transition-colors",
                    active
                      ? getClaudeProviderBadgeStyle(p.providerId)
                      : "bg-agy-code/60 border-white/[0.08] text-zinc-400",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedClaudeProfileId(p.id);
                      setLeftSearch("");
                    }}
                    className={cn(
                      "inline-flex items-center gap-1.5 pl-2.5 py-1 min-h-[34px] md:min-h-0 transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-agy-accent/40",
                      isDefault ? "pr-1.5" : "pr-2.5",
                      !active && "hover:text-zinc-200 hover:bg-white/[0.04]",
                    )}
                  >
                    <span
                      className={cn(
                        "w-1.5 h-1.5 rounded-full shrink-0",
                        p.configured ? "bg-emerald-400" : "bg-zinc-600",
                      )}
                    />
                    <span>{p.label}</span>
                    <span className="text-[10px] font-mono opacity-80">
                      {chosen}/{items.length}
                    </span>
                    {claudeDirtyByProfile[p.id] && (
                      <span
                        title="Profile có thay đổi chưa lưu"
                        className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
                      />
                    )}
                    {isDefault && (
                      <span
                        title="Profile mặc định cho Anthropic Compat"
                        className="px-1.5 py-px rounded-full bg-coastal-500 text-white text-[9.5px] font-medium shrink-0"
                      >
                        Mặc định
                      </span>
                    )}
                  </button>
                  {!isDefault && (
                    <button
                      type="button"
                      disabled={settingDefaultClaudeId !== null}
                      onClick={() => void handleSetDefaultClaudeProfile(p.id)}
                      title={`Đặt "${p.label}" làm profile mặc định cho Anthropic Compat`}
                      aria-label={`Đặt ${p.label} làm profile mặc định cho Anthropic Compat`}
                      className={cn(
                        "inline-flex items-center justify-center px-2.5 md:px-2 min-h-[34px] md:min-h-0 border-l border-white/[0.10] transition-colors disabled:opacity-50",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-agy-accent/40",
                        active
                          ? "hover:bg-white/[0.10]"
                          : "hover:text-amber-300 hover:bg-white/[0.04]",
                      )}
                    >
                      {settingDefault ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Star className="w-3.5 h-3.5" />
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Per-profile pills for OpenAI Compat */}
        {activeProvider === "codex" && hasOpenAiCompatProfiles && (
          <div className="flex flex-wrap items-center gap-1.5 pb-1 border-b border-white/[0.05]">
            <span className="text-[10.5px] font-medium text-zinc-400 mr-1">Profile:</span>
            {openAiCompatProfiles.map((p) => {
              const active = p.id === activeOpenAiCompatProfile?.id;
              const isDefault = p.id === openAiCompatDefaultProfileId;
              const items = openAiCompatItemsByProfileId[p.id] ?? [];
              const validSet = new Set(items.map((m) => m.id));
              const chosen = (openAiCompatDraftIdsByProfile[p.id] ?? []).filter((id) =>
                validSet.has(id),
              ).length;
              const settingDefault = settingDefaultOpenAiCompatId === p.id;
              return (
                <div
                  key={p.id}
                  className={cn(
                    "inline-flex items-stretch rounded-lg border overflow-hidden text-[11px] font-medium transition-colors",
                    active
                      ? getOpenAiCompatProviderBadgeStyle(p.providerId)
                      : "bg-agy-code/60 border-white/[0.08] text-zinc-400",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedOpenAiCompatProfileId(p.id);
                      setLeftSearch("");
                    }}
                    className={cn(
                      "inline-flex items-center gap-1.5 pl-2.5 py-1 min-h-[34px] md:min-h-0 transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-agy-accent/40",
                      isDefault ? "pr-1.5" : "pr-2.5",
                      !active && "hover:text-zinc-200 hover:bg-white/[0.04]",
                    )}
                  >
                    <span
                      className={cn(
                        "w-1.5 h-1.5 rounded-full shrink-0",
                        p.configured ? "bg-emerald-400" : "bg-zinc-600",
                      )}
                    />
                    <span>{p.label}</span>
                    <span className="text-[10px] font-mono opacity-80">
                      {chosen}/{items.length}
                    </span>
                    {openAiCompatDirtyByProfile[p.id] && (
                      <span
                        title="Profile có thay đổi chưa lưu"
                        className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
                      />
                    )}
                    {isDefault && (
                      <span
                        title="Profile mặc định cho OpenAI Compat"
                        className="px-1.5 py-px rounded-full bg-coastal-500 text-white text-[9.5px] font-medium shrink-0"
                      >
                        Mặc định
                      </span>
                    )}
                  </button>
                  {!isDefault && (
                    <button
                      type="button"
                      disabled={settingDefaultOpenAiCompatId !== null}
                      onClick={() => void handleSetDefaultOpenAiCompatProfile(p.id)}
                      title={`Đặt "${p.label}" làm profile mặc định cho OpenAI Compat`}
                      aria-label={`Đặt ${p.label} làm profile mặc định cho OpenAI Compat`}
                      className={cn(
                        "inline-flex items-center justify-center px-2.5 md:px-2 min-h-[34px] md:min-h-0 border-l border-white/[0.10] transition-colors disabled:opacity-50",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-agy-accent/40",
                        active
                          ? "hover:bg-white/[0.10]"
                          : "hover:text-amber-300 hover:bg-white/[0.04]",
                      )}
                    >
                      {settingDefault ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Star className="w-3.5 h-3.5" />
                      )}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5 min-w-0">
            <div className="text-xs font-semibold text-zinc-200 flex flex-wrap items-center gap-2">
              <span>
                Visible Models ({selectedModels.length}/{activeItems.length})
              </span>
              {activeProvider === "codex" &&
                (!activeOpenAiCompatProfile ||
                  activeOpenAiCompatProfile.capabilities.nightDiscount) && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 text-[10px] font-mono font-medium px-2 py-0.5 rounded-full",
                    nightDiscountActive
                      ? "bg-amber-400 text-zinc-950"
                      : "bg-zinc-700 text-zinc-100",
                  )}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                  {nightDiscountActive
                    ? "Night Discount Active (21:00–07:00 VN)"
                    : "Night Discount: 21:00–07:00 VN"}
                </span>
              )}
            </div>
            <p className="text-[11px] text-zinc-500">
              Kéo từ cột All sang Selected để hiển thị trong Chat &amp; Subagent; kéo hoặc dùng mũi tên bên Selected để đổi thứ tự.
              {((activeProvider === "claude-code" &&
                claudeProfiles.some((p) => p.id !== claudeDefaultProfileId)) ||
                (activeProvider === "codex" &&
                  openAiCompatProfiles.some((p) => p.id !== openAiCompatDefaultProfileId))) &&
                " Bấm ☆ trên profile để đặt profile mặc định dùng cho Chat mới."}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="secondary"
              disabled={activeItems.length === 0}
              onClick={() => setActiveSelection(() => activeItems.map((m) => m.id))}
              className="gap-1"
            >
              <ArrowRight className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              <span>All</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={activeDraftIds.length === 0}
              onClick={() => setActiveSelection(() => [])}
              className="gap-1"
            >
              <Trash2 className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              <span>Clear</span>
            </Button>
            <Button
              size="icon-sm"
              variant="secondary"
              disabled={Boolean(syncingProvider) || activeSyncLoading}
              onClick={() => void handleSyncActiveProvider()}
              title="Đồng bộ danh sách model mới nhất"
              aria-label="Đồng bộ danh sách model"
            >
              <RefreshCw
                className={cn(
                  "w-3.5 h-3.5 sm:w-3 sm:h-3",
                  activeSyncLoading && "animate-spin",
                )}
              />
            </Button>
          </div>
        </div>

        {/* 2-Column Drag & Drop Transfer Table */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Left Column: All / Available Models */}
          <div
            onDragOver={(e) => {
              if (dragRef.current?.from === "right") {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setOverZone("left");
                setDropIndicator(null);
              }
            }}
            onDragLeave={() => {
              setOverZone((curr) => (curr === "left" ? null : curr));
            }}
            onDrop={(e) => {
              e.preventDefault();
              const payload = dragRef.current;
              if (payload?.from === "right") {
                removeModel(payload.id);
              }
              clearDragState();
            }}
            className={cn(
              "rounded-xl border flex flex-col bg-agy-sidebar/70 transition-colors",
              overZone === "left"
                ? "border-rose-400/50 bg-rose-950/10"
                : "border-white/[0.07]",
            )}
          >
            <div className="px-2.5 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-zinc-300">
                All ({availableModels.length})
              </span>
              <div className="relative flex-1 max-w-44">
                <Search className="w-3 h-3 text-zinc-500 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  value={leftSearch}
                  onChange={(e) => setLeftSearch(e.target.value)}
                  placeholder="Filter..."
                  className="w-full bg-agy-surface border border-white/[0.08] rounded-lg pl-6 pr-2 py-1.5 sm:py-0.5 text-base sm:text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-amber-400/50"
                />
              </div>
            </div>

            <div className="p-1.5 space-y-1 h-80 overflow-y-auto">
              {activeItems.length === 0 ? (
                <div className="h-full flex items-center justify-center text-[11px] text-zinc-500 px-3 text-center">
                  Chưa có model nào cho provider này — kiểm tra cấu hình/đăng nhập ở mục phía trên rồi bấm Sync.
                </div>
              ) : availableModels.length === 0 ? (
                <div className="h-full flex items-center justify-center text-[11px] text-zinc-500 px-3 text-center">
                  {leftSearch.trim()
                    ? "Không khớp model nào"
                    : "Tất cả model đã nằm bên Selected (kéo về đây để ẩn)"}
                </div>
              ) : (
                availableModels.map((m) => (
                  <div
                    key={m.id}
                    draggable
                    onDragStart={(e) => {
                      dragRef.current = { id: m.id, from: "left" };
                      setDraggingId(m.id);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", m.id);
                    }}
                    onDragEnd={clearDragState}
                    onDoubleClick={() => addModelAt(m.id)}
                    title={m.pricingShort ? `${m.id} · ${m.pricingShort} /1M` : m.id}
                    className={cn(
                      "group flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border border-white/[0.06] bg-agy-surface/75 hover:bg-agy-elevated hover:border-white/[0.12] text-xs cursor-grab active:cursor-grabbing select-none",
                      draggingId === m.id && "opacity-45",
                    )}
                  >
                    <div className="flex items-start gap-1.5 min-w-0 flex-1">
                      <GripVertical className="w-3.5 h-3.5 text-zinc-600 group-hover:text-zinc-400 shrink-0 mt-0.5" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-zinc-200 font-medium">{m.label}</div>
                        {m.pricingShort && (
                          <div className="truncate text-[10px] font-mono text-zinc-400">
                            {m.pricingShort}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {renderRowBadges(m)}
                      <Button
                        variant="bare"
                        size="icon-2xs"
                        onClick={() => addModelAt(m.id)}
                        title="Add to Selected"
                        className="text-zinc-400 hover:bg-amber-500/20 hover:text-amber-300"
                      >
                        <Plus className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Right Column: Selected Models (Ordered) */}
          <div
            onDragOver={(e) => {
              if (dragRef.current) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setOverZone("right");
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setOverZone((curr) => (curr === "right" ? null : curr));
                setDropIndicator(null);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              const payload = dragRef.current;
              if (payload) {
                addModelAt(
                  payload.id,
                  dropIndicator?.targetId,
                  dropIndicator?.position ?? "after",
                );
              }
              clearDragState();
            }}
            className={cn(
              "rounded-xl border flex flex-col bg-agy-sidebar/70 transition-colors",
              overZone === "right"
                ? "border-amber-400/50 bg-amber-500/10"
                : "border-white/[0.07]",
            )}
          >
            <div className="px-2.5 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-amber-300">
                Selected ({selectedModels.length})
              </span>
              <span className="text-[10px] text-zinc-500">Thứ tự dropdown chat</span>
            </div>

            <div className="p-1.5 space-y-1 h-80 overflow-y-auto">
              {selectedModels.length === 0 ? (
                <div className="h-full flex items-center justify-center text-[11px] text-zinc-500 px-3 text-center border border-dashed border-white/[0.08] rounded-lg">
                  Kéo model từ cột All bên trái thả vào đây
                </div>
              ) : (
                selectedModels.map((m, idx) => {
                  const showBefore =
                    dropIndicator?.targetId === m.id && dropIndicator.position === "before";
                  const showAfter =
                    dropIndicator?.targetId === m.id && dropIndicator.position === "after";
                  return (
                    <div
                      key={m.id}
                      draggable
                      onDragStart={(e) => {
                        dragRef.current = { id: m.id, from: "right" };
                        setDraggingId(m.id);
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", m.id);
                      }}
                      onDragOver={(e) => {
                        if (!dragRef.current || dragRef.current.id === m.id) return;
                        e.preventDefault();
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        const position =
                          e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                        setOverZone("right");
                        setDropIndicator({ targetId: m.id, position });
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const payload = dragRef.current;
                        if (payload && payload.id !== m.id) {
                          const rect = e.currentTarget.getBoundingClientRect();
                          const position =
                            e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                          addModelAt(payload.id, m.id, position);
                        }
                        clearDragState();
                      }}
                      onDragEnd={clearDragState}
                      title={m.pricingShort ? `${m.id} · ${m.pricingShort} /1M` : m.id}
                      className={cn(
                        "group flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border border-amber-400/25 bg-agy-surface hover:border-amber-400/45 text-xs cursor-grab active:cursor-grabbing select-none",
                        draggingId === m.id && "opacity-45",
                        showBefore && "border-t-2 border-t-amber-400",
                        showAfter && "border-b-2 border-b-amber-400",
                      )}
                    >
                      <div className="flex items-start gap-1.5 min-w-0 flex-1">
                        <GripVertical className="w-3.5 h-3.5 text-zinc-500 group-hover:text-amber-300 shrink-0 mt-0.5" />
                        <span className="text-[10px] font-mono text-zinc-500 w-4 text-right shrink-0 mt-0.5">
                          {idx + 1}.
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-zinc-100 font-medium">{m.label}</div>
                          {m.pricingShort && (
                            <div className="truncate text-[10px] font-mono text-zinc-400">
                              {m.pricingShort}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        {renderRowBadges(m)}
                        <Button
                          variant="bare"
                          size="icon-2xs"
                          disabled={idx === 0}
                          onClick={() => nudgeModel(m.id, -1)}
                          title="Move up"
                          className="text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
                        >
                          <ArrowUp className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                        </Button>
                        <Button
                          variant="bare"
                          size="icon-2xs"
                          disabled={idx === selectedModels.length - 1}
                          onClick={() => nudgeModel(m.id, 1)}
                          title="Move down"
                          className="text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
                        >
                          <ArrowDown className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                        </Button>
                        <Button
                          variant="bare"
                          size="icon-2xs"
                          onClick={() => removeModel(m.id)}
                          title="Remove from Selected"
                          className="text-zinc-400 hover:bg-rose-500/15 hover:text-rose-300"
                        >
                          <X className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
