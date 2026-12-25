import { ExternalLink, FileSpreadsheet, FileWarning, Loader2, Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { handleTabListKeyDown } from "../../ui/InlineConfirm";
import { cn } from "../../../lib/cn";
import {
  indexToColLetters,
  parseDelimitedTable,
  parseXlsxBuffer,
  type ParsedWorkbook,
} from "../../../lib/xlsx-parser";

export default function SpreadsheetPreview({
  src,
  downloadSrc,
  name,
  mimeType,
}: {
  src: string;
  downloadSrc?: string;
  name: string;
  mimeType?: string;
}) {
  const viewId = useId();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [workbook, setWorkbook] = useState<ParsedWorkbook | null>(null);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setWorkbook(null);
    setActiveSheetIdx(0);
    setSearchQuery("");

    void (async () => {
      try {
        const res = await fetch(src, {
          signal: controller.signal,
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} (${res.statusText || "Failed to fetch file"})`);
        }

        const lowerName = name.toLowerCase();
        const lowerMime = (mimeType ?? "").toLowerCase();
        let parsed: ParsedWorkbook;
        if (lowerName.endsWith(".tsv") || lowerMime.includes("tab-separated-values")) {
          const text = await res.text();
          parsed = parseDelimitedTable(text, "\t", name);
        } else if (lowerName.endsWith(".csv") || lowerMime.includes("text/csv")) {
          const text = await res.text();
          parsed = parseDelimitedTable(text, ",", name);
        } else {
          const buf = await res.arrayBuffer();
          parsed = await parseXlsxBuffer(buf);
        }

        if (controller.signal.aborted) return;
        setWorkbook(parsed);
        setLoading(false);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Không thể đọc bảng tính.");
        setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [src, name, mimeType]);

  const sheets = workbook?.sheets ?? [];
  const safeIdx = Math.min(Math.max(0, activeSheetIdx), Math.max(0, sheets.length - 1));
  const activeSheet = sheets[safeIdx] ?? null;

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const matchCount = useMemo(() => {
    if (!activeSheet || !trimmedQuery) return 0;
    let count = 0;
    for (const row of activeSheet.rows) {
      for (const cell of row) {
        if (!cell.skipped && cell.value.toLowerCase().includes(trimmedQuery)) {
          count += 1;
        }
      }
    }
    return count;
  }, [activeSheet, trimmedQuery]);

  if (loading) {
    return (
      <div role="status" aria-busy="true" className="w-full h-full flex flex-col items-center justify-center gap-2 bg-agy-code text-xs text-zinc-400">
        <Loader2 aria-hidden="true" className="w-5 h-5 animate-spin text-agy-accent" />
        <span>Đang đọc dữ liệu bảng tính…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div role="alert" className="w-full h-full flex items-center justify-center bg-agy-code p-4">
        <div className="max-w-md w-full rounded-xl border border-rose-400/25 bg-rose-500/10 p-5 text-center space-y-2.5 text-xs">
          <FileWarning aria-hidden="true" className="w-7 h-7 text-rose-300 mx-auto" />
          <p className="font-medium text-rose-200">Không xem được file bảng tính này</p>
          <p className="text-rose-200/80 break-words">{error}</p>
          <div className="flex items-center justify-center gap-3 pt-1">
            {downloadSrc && (
              <a
                href={downloadSrc}
                download={name}
                className="text-amber-200 hover:text-amber-100 underline underline-offset-2"
              >
                Tải xuống
              </a>
            )}
            <a
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-coastal-300 hover:text-coastal-200 underline underline-offset-2"
            >
              <ExternalLink aria-hidden="true" className="w-3 h-3" />
              Mở tab mới
            </a>
          </div>
        </div>
      </div>
    );
  }

  if (!activeSheet) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-agy-code text-xs text-zinc-400">
        <FileSpreadsheet aria-hidden="true" className="w-6 h-6 text-zinc-500" />
        <span>Workbook không có sheet nào.</span>
      </div>
    );
  }

  const colCount = activeSheet.rows[0]?.length ?? 0;

  return (
    <div className="flex flex-col w-full h-full min-h-0 bg-agy-canvas text-zinc-200">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-white/[0.08] bg-agy-sidebar shrink-0">
        <div
          role="tablist"
          aria-label="Trang tính"
          onKeyDown={handleTabListKeyDown}
          className="flex items-center gap-1 overflow-x-auto overscroll-x-contain min-w-0 max-w-full"
        >
          {sheets.map((sheet, idx) => {
            const active = idx === safeIdx;
            return (
              <button
                key={`${sheet.name}-${idx}`}
                type="button"
                role="tab"
                id={`${viewId}-sheet-${idx}`}
                aria-selected={active}
                aria-controls={`${viewId}-panel`}
                tabIndex={active ? 0 : -1}
                onClick={() => setActiveSheetIdx(idx)}
                className={cn(
                  "px-2.5 py-1 rounded-md text-[11.5px] font-medium whitespace-nowrap border transition-colors",
                  active
                    ? "bg-agy-elevated text-amber-200 border-amber-300/35"
                    : "bg-transparent text-zinc-400 border-transparent hover:text-zinc-200 hover:bg-white/[0.05]",
                )}
              >
                {sheet.name}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex items-center">
            <Search aria-hidden="true" className="w-3 h-3 text-zinc-500 absolute left-2 pointer-events-none" />
            <label className="sr-only" htmlFor={viewId}>Tìm kiếm trong sheet</label>
            <input
              id={viewId}
              spellCheck={false}
              autoComplete="off"
              onKeyDown={(e) => {
                if (e.key !== "Escape" || !searchQuery) return;
                e.preventDefault();
                e.stopPropagation();
                setSearchQuery("");
              }}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm ô…"
              className="h-7 w-36 sm:w-44 rounded-md bg-agy-canvas border border-white/[0.1] pl-6 pr-6 text-[11.5px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Xoá tìm kiếm"
                className="absolute right-0 p-1.5 text-zinc-500 hover:text-zinc-200"
              >
                <X aria-hidden="true" className="w-3 h-3" />
              </button>
            )}
          </div>
          <span aria-live="polite" className="text-[10.5px] font-mono tabular-nums text-amber-200/90 shrink-0">
            {trimmedQuery ? `${matchCount} ô khớp` : ""}
          </span>
          <span className="text-[11px] font-mono text-zinc-500 shrink-0 tabular-nums">
            {activeSheet.totalRows} dòng · {activeSheet.totalCols} cột
          </span>
        </div>
      </div>

      {(activeSheet.truncatedRows || activeSheet.truncatedCols) && (
        <div className="px-3 py-1.5 bg-amber-950/60 border-b border-amber-400/25 text-[11px] text-amber-200 shrink-0">
          Đang hiển thị tối đa {activeSheet.rows.length} dòng × {colCount} cột đầu tiên. Tải xuống để xem đầy đủ.
        </div>
      )}

      <div
        role="tabpanel"
        id={`${viewId}-panel`}
        aria-labelledby={`${viewId}-sheet-${safeIdx}`}
        className="flex flex-col flex-1 min-h-0"
      >
        {activeSheet.rows.length === 0 || colCount === 0 ? (
          <div className="flex-1 flex items-center justify-center bg-agy-code text-xs text-zinc-500">
            Sheet trống (không có dữ liệu).
          </div>
        ) : (
          <div role="region" aria-label={activeSheet.name} tabIndex={0} className="flex-1 min-h-0 overflow-auto overscroll-contain bg-agy-code">
            <table aria-label={`${name} · ${activeSheet.name}`} className="border-separate border-spacing-0 text-xs text-zinc-200 min-w-full">
              <thead>
                <tr>
                  <th scope="col" className="sticky top-0 left-0 z-30 w-11 min-w-11 bg-agy-sidebar border-r border-b border-white/[0.1] px-2 py-1 text-center font-mono text-[10.5px] text-zinc-500 select-none">
                    #
                  </th>
                  {Array.from({ length: colCount }, (_, colIdx) => (
                    <th
                      scope="col"
                      key={colIdx}
                      className="sticky top-0 z-20 bg-agy-sidebar border-r border-b border-white/[0.1] px-2.5 py-1 text-center font-mono text-[10.5px] font-medium text-zinc-400 select-none whitespace-nowrap"
                    >
                      {indexToColLetters(colIdx)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {activeSheet.rows.map((row, rIdx) => (
                  <tr key={rIdx} className="hover:bg-white/[0.025]">
                    <th scope="row" className="sticky left-0 z-10 bg-agy-sidebar border-r border-b border-white/[0.08] px-2 py-1 text-center font-mono text-[10.5px] font-normal text-zinc-500 select-none">
                      {rIdx + 1}
                    </th>
                    {row.map((cell, cIdx) => {
                      if (cell.skipped) return null;
                      const isMatch =
                        Boolean(trimmedQuery) &&
                        cell.value.toLowerCase().includes(trimmedQuery);
                      return (
                        <td
                          key={cIdx}
                          rowSpan={cell.rowSpan}
                          colSpan={cell.colSpan}
                          className={cn(
                            "border-r border-b border-white/[0.08] px-2.5 py-1 align-top tabular-nums text-[12px] leading-snug whitespace-pre-wrap break-words max-w-[340px]",
                            isMatch
                              ? "bg-amber-500/20 text-amber-100 font-semibold underline underline-offset-2"
                              : cell.value.startsWith("=")
                                ? "text-coastal-300 font-mono text-[11px]"
                                : "text-zinc-200",
                          )}
                        >
                          {cell.value}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
