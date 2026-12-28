import type { HqReplyRef, ProjectRecord } from "@studio/protocol";
import { ArrowUp, AtSign, CornerUpLeft, Loader2, Square, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../ui/Button";

export function HqComposer({
  projects,
  replyRef,
  selectedProjectId,
  sending,
  streaming,
  disabled,
  placeholder,
  focusNonce,
  onClearReplyRef,
  onSelectProject,
  onSend,
  onStop,
}: {
  projects: ProjectRecord[];
  replyRef: HqReplyRef | null;
  selectedProjectId: string | null;
  sending: boolean;
  streaming: boolean;
  disabled?: boolean;
  placeholder?: string;
  focusNonce?: number;
  onClearReplyRef: () => void;
  onSelectProject: (projectId: string | null) => void;
  onSend: (text: string) => Promise<void> | void;
  onStop: () => void;
}) {
  const [text, setText] = useState("");
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (focusNonce) textareaRef.current?.focus();
  }, [focusNonce]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text]);

  const selectedProject = useMemo(
    () => (selectedProjectId ? projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [projects, selectedProjectId],
  );

  const filteredProjects = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return projects
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
      .slice(0, 6);
  }, [mentionQuery, projects]);

  const detectMention = (value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const match = before.match(/(?:^|\s)@([A-Za-z0-9_.-]*)$/);
    if (match) {
      setMentionQuery(match[1] ?? "");
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  };

  const applyProjectMention = (project: ProjectRecord) => {
    onSelectProject(project.id);
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? text.length;
    const before = text.slice(0, cursor).replace(/(?:^|\s)@[A-Za-z0-9_.-]*$/, (m) =>
      m.startsWith(" ") ? " " : "",
    );
    const after = text.slice(cursor);
    setText(`${before}${after}`.trimStart());
    setMentionQuery(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || sending || streaming || disabled) return;
    setText("");
    setMentionQuery(null);
    void onSend(trimmed);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionQuery !== null && filteredProjects.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % filteredProjects.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + filteredProjects.length) % filteredProjects.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applyProjectMention(filteredProjects[mentionIndex] ?? filteredProjects[0]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="shrink-0 border-t border-white/[0.06] bg-agy-canvas/95 backdrop-blur px-3 md:px-6 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div className="relative max-w-3xl mx-auto">
        {mentionQuery !== null && filteredProjects.length > 0 && (
          <div className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl border border-white/[0.12] bg-agy-elevated shadow-[0_16px_40px_rgba(0,0,0,0.6)] p-1 z-30">
            {filteredProjects.map((project, idx) => (
              <button
                key={project.id}
                type="button"
                onClick={() => applyProjectMention(project)}
                className={`w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition-colors cursor-pointer ${
                  idx === mentionIndex
                    ? "bg-white/[0.1] text-zinc-100"
                    : "text-zinc-300 hover:bg-white/[0.06]"
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <AtSign aria-hidden="true" className="w-3.5 h-3.5 text-agy-accent shrink-0" />
                  <span className="font-medium truncate">{project.name}</span>
                </span>
                <span className="font-mono text-[10.5px] text-zinc-500 truncate max-w-[45%]">
                  {project.path}
                </span>
              </button>
            ))}
          </div>
        )}

        <div className="rounded-3xl border border-white/[0.1] bg-agy-surface px-3.5 py-2.5 shadow-[0_8px_28px_rgba(0,0,0,0.35)] focus-within:border-agy-accent/45 transition-colors">
          {(replyRef || selectedProject) && (
            <div className="flex flex-wrap items-center gap-1.5 mb-2">
              {replyRef && (
                <span className="inline-flex items-center gap-1.5 max-w-full rounded-full bg-agy-elevated px-2.5 py-1 text-[11px] text-zinc-200">
                  <CornerUpLeft aria-hidden="true" className="w-3 h-3 text-agy-accent shrink-0" />
                  <span className="truncate max-w-[260px]">{replyRef.label}</span>
                  <button
                    type="button"
                    onClick={onClearReplyRef}
                    aria-label="Bỏ tham chiếu"
                    className="rounded-full p-0.5 text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.1] cursor-pointer"
                  >
                    <X aria-hidden="true" className="w-3 h-3" />
                  </button>
                </span>
              )}
              {selectedProject && (
                <span className="inline-flex items-center gap-1 rounded-full bg-coastal-500 px-2.5 py-1 text-[11px] font-semibold text-white">
                  <AtSign aria-hidden="true" className="w-3 h-3 shrink-0" />
                  <span>{selectedProject.name}</span>
                  <button
                    type="button"
                    onClick={() => onSelectProject(null)}
                    aria-label="Bỏ chọn project"
                    className="rounded-full p-0.5 text-white/80 hover:text-white cursor-pointer"
                  >
                    <X aria-hidden="true" className="w-3 h-3" />
                  </button>
                </span>
              )}
            </div>
          )}

          <div className="flex items-end gap-2">
            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              disabled={disabled}
              placeholder={
                placeholder ?? "Ra lệnh cho Chief HQ… (gõ @ để chọn project, Enter để gửi)"
              }
              onChange={(e) => {
                const next = e.target.value;
                setText(next);
                detectMention(next, e.target.selectionStart ?? next.length);
              }}
              onKeyDown={handleKeyDown}
              className="flex-1 min-h-[26px] max-h-[180px] resize-none bg-transparent text-[13.5px] leading-relaxed text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:opacity-50"
            />
            {streaming ? (
              <Button
                size="icon-md"
                variant="secondary"
                aria-label="Dừng Chief"
                title="Dừng Chief"
                onClick={onStop}
                className="shrink-0"
              >
                <Square aria-hidden="true" className="w-3.5 h-3.5 fill-current" />
              </Button>
            ) : (
              <Button
                size="icon-md"
                variant="primary"
                disabled={disabled || sending || !text.trim()}
                aria-label="Gửi lệnh"
                title="Gửi lệnh (Enter)"
                onClick={submit}
                className="shrink-0"
              >
                {sending ? (
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                ) : (
                  <ArrowUp aria-hidden="true" className="w-4 h-4" />
                )}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
