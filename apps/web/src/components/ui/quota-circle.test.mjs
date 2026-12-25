import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBottomArcPath,
  buildTopArcPath,
  getQuotaStrokeClass,
  getQuotaTrackClass,
  parseAgyQuotaCircles,
  parseCodexQuotaCircles,
  parseGatewayQuotaCircle,
  parseMuseQuotaCircle,
} from "./quotaCircleLogic.ts";

const NOW = Date.parse("2026-12-25T12:00:00Z");

test("buildTopArcPath and buildBottomArcPath avoid zero-length dots and set sweep/largeArc flags properly", () => {
  assert.equal(buildTopArcPath(0), null);
  assert.equal(buildTopArcPath(-5), null);
  assert.equal(buildBottomArcPath(0), null);

  const topFull = buildTopArcPath(100);
  assert.ok(topFull);
  // 184° upper sweep -> largeArcFlag=1, sweepFlag=1
  assert.match(topFull, /A 9\.2 9\.2 0 1 1 /);

  const topHalf = buildTopArcPath(50);
  assert.ok(topHalf);
  // 92° upper sweep -> largeArcFlag=0, sweepFlag=1
  assert.match(topHalf, /A 9\.2 9\.2 0 0 1 /);

  const bottomFull = buildBottomArcPath(100);
  assert.ok(bottomFull);
  // 116° lower sweep counter-clockwise -> largeArcFlag=0, sweepFlag=0
  assert.match(bottomFull, /A 9\.2 9\.2 0 0 0 /);
});

test("getQuotaStrokeClass and getQuotaTrackClass follow design contract colors (emerald/amber/rose)", () => {
  assert.equal(getQuotaStrokeClass(80), "stroke-emerald-400");
  assert.equal(getQuotaStrokeClass(50), "stroke-emerald-400");
  assert.equal(getQuotaStrokeClass(49), "stroke-amber-400");
  assert.equal(getQuotaStrokeClass(15), "stroke-amber-400");
  assert.equal(getQuotaStrokeClass(14), "stroke-rose-400");
  assert.equal(getQuotaStrokeClass(90, true), "stroke-rose-400");
  assert.equal(getQuotaStrokeClass(null), "stroke-zinc-600");

  assert.equal(getQuotaTrackClass(0), "stroke-rose-400/35");
  assert.equal(getQuotaTrackClass(40, true), "stroke-rose-400/35");
  assert.equal(getQuotaTrackClass(40), "stroke-white/[0.14]");
});

test("parseAgyQuotaCircles orders Gemini (G) before Claude (C) with top=5h and bottom=Weekly", () => {
  const circles = parseAgyQuotaCircles(
    {
      nodeId: "hub",
      available: true,
      fetchedAt: NOW,
      groups: [
        {
          name: "Claude & GPT",
          buckets: [
            { id: "c-week", name: "Weekly", window: "weekly", remainingFraction: 0.25 },
            {
              id: "c-5h",
              name: "5h",
              window: "5h",
              remainingFraction: 0.8,
              resetTime: "2026-12-25T14:30:00Z",
            },
          ],
        },
        {
          name: "Gemini",
          buckets: [
            { id: "g-5h", name: "Five Hour", window: "5h", remainingFraction: 0.65 },
            { id: "g-week", name: "Weekly", window: "weekly", remainingFraction: 0.1 },
          ],
        },
      ],
    },
    NOW,
  );

  assert.equal(circles.length, 2);
  assert.equal(circles[0].glyph, "G");
  assert.equal(circles[0].mode, "split");
  assert.equal(circles[0].topPct, 65);
  assert.equal(circles[0].bottomPct, 10);
  assert.equal(circles[0].bottomLabel, "Weekly");

  assert.equal(circles[1].glyph, "C");
  assert.equal(circles[1].mode, "split");
  assert.equal(circles[1].topPct, 80);
  assert.equal(circles[1].bottomPct, 25);
  assert.match(circles[1].tooltip, /5h \(trên\): 80%/);
  assert.match(circles[1].tooltip, /Weekly \(dưới\): 25%/);
});

test("parseCodexQuotaCircles maps short/5h window to top arc and weekly window to bottom arc", () => {
  const single = parseCodexQuotaCircles(
    {
      available: true,
      fetchedAt: NOW,
      buckets: [
        {
          limitId: "codex",
          limitName: "Codex",
          windows: [
            {
              id: "primary:300",
              label: "5h",
              usedPercent: 20,
              remainingPercent: 80,
              windowDurationMins: 300,
              resetsAt: NOW + 3_600_000,
            },
            {
              id: "secondary:10080",
              label: "Weekly",
              usedPercent: 60,
              remainingPercent: 40,
              windowDurationMins: 10080,
              resetsAt: NOW + 2 * 86_400_000,
            },
          ],
        },
      ],
    },
    NOW,
  );

  assert.equal(single.length, 1);
  assert.equal(single[0].glyph, undefined);
  assert.equal(single[0].mode, "split");
  assert.equal(single[0].topPct, 80);
  assert.equal(single[0].bottomPct, 40);

  const multi = parseCodexQuotaCircles(
    {
      available: true,
      fetchedAt: NOW,
      buckets: [
        {
          limitId: "codex",
          limitName: "Codex",
          windows: [
            { id: "primary:300", label: "5h", usedPercent: 10, remainingPercent: 90, windowDurationMins: 300 },
          ],
        },
        {
          limitId: "codex_bengalfox",
          limitName: "GPT-5.3-Codex-Spark",
          windows: [
            { id: "primary:300", label: "5h", usedPercent: 50, remainingPercent: 50, windowDurationMins: 300 },
            { id: "secondary:10080", label: "Weekly", usedPercent: 88, remainingPercent: 12, windowDurationMins: 10080 },
          ],
        },
      ],
    },
    NOW,
  );

  assert.equal(multi.length, 2);
  assert.equal(multi[0].glyph, "C");
  assert.equal(multi[0].mode, "single");
  assert.equal(multi[1].glyph, "S");
  assert.equal(multi[1].mode, "split");
  assert.equal(multi[1].topPct, 50);
  assert.equal(multi[1].bottomPct, 12);
});

test("parseMuseQuotaCircle uses single circle for weekly-only and split arc (bottom=weekly) when topup exists", () => {
  const resetSec = Math.floor((NOW + 3 * 86_400_000) / 1000);
  const weeklyOnly = parseMuseQuotaCircle(
    {
      tierId: "pro",
      tierName: "Pro",
      isPaid: true,
      percentUsed: 32,
      quotaStatus: "ok",
      resetsAt: resetSec,
      usageLabel: "Hạn mức tuần",
      usageValueLabel: null,
      topupLabel: null,
      topupValueLabel: null,
      topupBalance: null,
      topupTotal: null,
      topupPercentUsed: null,
      renewsAt: null,
      fetchedAt: NOW,
    },
    NOW,
  );
  assert.ok(weeklyOnly);
  assert.equal(weeklyOnly.mode, "single");
  assert.equal(weeklyOnly.singlePct, 68);
  assert.equal(weeklyOnly.singleReset, "3d");

  const withTopup = parseMuseQuotaCircle(
    {
      tierId: "pro",
      tierName: "Pro",
      isPaid: true,
      percentUsed: 75,
      quotaStatus: "ok",
      resetsAt: resetSec,
      usageLabel: "Hạn mức tuần",
      usageValueLabel: null,
      topupLabel: "Additional tokens",
      topupValueLabel: "$12 / $20",
      topupBalance: 12,
      topupTotal: 20,
      topupPercentUsed: 40,
      renewsAt: null,
      fetchedAt: NOW,
    },
    NOW,
  );
  assert.ok(withTopup);
  assert.equal(withTopup.mode, "split");
  assert.equal(withTopup.topPct, 60);
  assert.equal(withTopup.bottomPct, 25);
  assert.equal(withTopup.bottomLabel, "Hạn mức tuần");
  assert.equal(withTopup.bottomReset, "3d");
});

test("parseGatewayQuotaCircle handles percentage, pay-as-you-go ($), and unsupported", () => {
  assert.equal(
    parseGatewayQuotaCircle({ available: false, unsupported: true, fetchedAt: NOW }, NOW),
    null,
  );

  const pctCircle = parseGatewayQuotaCircle(
    {
      profileId: "p1",
      available: true,
      remainingPercent: 42.4,
      remainingUsd: 4.24,
      limitUsd: 10,
      fetchedAt: NOW,
    },
    NOW,
  );
  assert.ok(pctCircle);
  assert.equal(pctCircle.mode, "single");
  assert.equal(pctCircle.singlePct, 42);
  assert.equal(pctCircle.glyph, undefined);

  const paygCircle = parseGatewayQuotaCircle(
    {
      profileId: "p2",
      available: true,
      remainingUsd: 15.5,
      fetchedAt: NOW,
    },
    NOW,
  );
  assert.ok(paygCircle);
  assert.equal(paygCircle.mode, "single");
  assert.equal(paygCircle.glyph, "$");
  assert.equal(paygCircle.singlePct, 100);
  assert.match(paygCircle.tooltip, /\$15\.50/);
});
