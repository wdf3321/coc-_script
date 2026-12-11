#!/usr/bin/env node
/**
 * Clash of Clans (CoC) 夜世界 (Builder Base) 暗夜女巫 (Night Witch) 自動打星/刷資源腳本 (TypeScript 版)
 * 已針對 OPPO CPH2723 (2640x1216) 實機校準。
 *
 * 特色：
 * - 零外部相依 (Pure Node.js 24+ 原生執行 TypeScript，不需 npm install 或任何影像套件)
 * - 直接零拷貝解析 `adb exec-out screencap` 原始 RGBA Buffer，像素偵測極速
 * - 完整保留逐格未下場補兵、紅線與洞穴地面偵測、二階段自動偵測與智慧開技能
 * - ADB 指令皆具逾時保護，避免無線 ADB 偶發瞬斷卡死
 *
 * 執行方式：
 *   node coc_night_witch_bot.ts -n 15
 *   node coc_night_witch_bot.ts -n 20 -s 192.168.50.176:46725 --max-sec 260
 */

import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

// =====================================================================
// 型別定義
// =====================================================================

type Point = readonly [number, number];
type RGB = readonly [number, number, number];
type ScreenSize = readonly [number, number];

interface RawImage {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
  readonly headerOffset: number;
}

// =====================================================================
// 以 OPPO CPH2723 (2640 x 1216) 實機校準之基準比例座標
// =====================================================================

const BASE_W = 2640;
const BASE_H = 1216;

// 英雄卡牌中心 x (卡牌範圍 x=384..531)
const HERO_BASE_X = 457;
// 第 1~8 格兵種卡牌中心 x (實測第 1~8 格等級徽章與中心點位置)
const WITCH_BASE_XS: readonly number[] = [650, 821, 992, 1163, 1334, 1505, 1675, 1839];
// 卡牌點擊高度 (卡牌頭像正中央，避開上方技能條與下方換兵鈕)
const CARD_TAP_Y = 1080;

const COORDS_RATIO = {
  // 1. 夜世界主畫面左下角「戰鬥」(Attack) 按鈕 (黃框 x=154..364, y=978..1183)
  attackBtn: [259 / BASE_W, 1080 / BASE_H] as Point,

  // 2. 開始進攻視窗右側綠色「立即尋找！」(Find Now) 按鈕 (綠框 x=1638..2053, y=729..867)
  findNowBtn: [1845 / BASE_W, 798 / BASE_H] as Point,

  // 3. 備用下兵點 (僅在『地圖紅線與棋盤邊界偵測』皆失敗時使用，偏左側外側避免點進紅線)
  deployPoints: [
    [460 / BASE_W, 580 / BASE_H],
    [500 / BASE_W, 540 / BASE_H],
    [430 / BASE_W, 610 / BASE_H],
    [520 / BASE_W, 520 / BASE_H],
  ] as readonly Point[],

  stage2DeployPoints: [
    [480 / BASE_W, 560 / BASE_H],
    [520 / BASE_W, 520 / BASE_H],
    [450 / BASE_W, 590 / BASE_H],
    [560 / BASE_W, 500 / BASE_H],
    [420 / BASE_W, 540 / BASE_H],
    [540 / BASE_W, 580 / BASE_H],
  ] as readonly Point[],

  // 4. 底部兵種列卡牌正中央頭像區
  slotHero: [HERO_BASE_X / BASE_W, CARD_TAP_Y / BASE_H] as Point,
  slotWitches: WITCH_BASE_XS.map((x): Point => [x / BASE_W, CARD_TAP_Y / BASE_H]),

  // 5. 結算畫面正下方綠色「回營」(Return Home) 按鈕 (綠框 x=1182..1458, y=974..1079)
  returnHomeBtn: [1320 / BASE_W, 1026 / BASE_H] as Point,

  // 6. 每日勝利之星獎勵彈窗「確定」按鈕 (實測綠框 x=1166..1478, y=888..1004)
  starBonusOkBtn: [1320 / BASE_W, 946 / BASE_H] as Point,
} as const;

// 掃描範圍 (基準座標)：地圖左半部，避開上方玩家名稱與下方「已強化」橫幅 / 兵種列
const MAP_SCAN_Y: readonly [number, number] = [300, 790];
const MAP_SCAN_X: readonly [number, number] = [200, 1300];
const MAP_SCAN_STEP_Y = 6;

// =====================================================================
// ADB 與零拷貝原始截圖工具
// =====================================================================

function nowSec(): number {
  return Date.now() / 1000;
}

function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function buildAdbArgs(args: string[], serial?: string): string[] {
  return serial ? ["-s", serial, ...args] : args;
}

function runAdb(args: string[], serial?: string, timeoutMs = 15_000): string {
  try {
    const out = execFileSync("adb", buildAdbArgs(args, serial), {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.trim();
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === "ETIMEDOUT") {
      console.log(`    -> [警告] ADB 指令逾時 (${(timeoutMs / 1000).toFixed(1)}s): ${args.slice(0, 3).join(" ")}`);
    }
    return "";
  }
}

/**
 * 透過未壓縮 `adb exec-out screencap` 零拷貝取得原始 RGBA Buffer，不需任何外部影像套件。
 */
function captureScreenRaw(serial?: string): RawImage | null {
  try {
    const raw = execFileSync("adb", buildAdbArgs(["exec-out", "screencap"], serial), {
      timeout: 4_500,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (raw.length > 16) {
      const width = raw.readUInt32LE(0);
      const height = raw.readUInt32LE(4);
      const expectedPixels = width * height * 4;
      if (width > 0 && width <= 4096 && height > 0 && height <= 4096 && raw.length >= expectedPixels + 12) {
        const headerOffset = raw.length - expectedPixels;
        return { width, height, data: raw, headerOffset };
      }
    }
  } catch {
    // 截圖偶發逾時或瞬斷時回傳 null，由外層迴圈重試
  }
  return null;
}

function getScreenLandscapeSize(serial?: string): ScreenSize {
  const out = runAdb(["shell", "wm", "size"], serial);
  const m = out.match(/(\d+)x(\d+)/);
  if (!m) {
    return [BASE_W, BASE_H];
  }
  const d1 = Number(m[1]);
  const d2 = Number(m[2]);
  return [Math.max(d1, d2), Math.min(d1, d2)];
}

function getRawPixel(img: RawImage, x: number, y: number): RGB {
  const cx = Math.min(img.width - 1, Math.max(0, x));
  const cy = Math.min(img.height - 1, Math.max(0, y));
  const idx = img.headerOffset + (cy * img.width + cx) * 4;
  return [img.data[idx], img.data[idx + 1], img.data[idx + 2]];
}

function px(img: RawImage, baseX: number, baseY: number): RGB {
  const x = Math.min(img.width - 1, Math.max(0, Math.trunc((baseX / BASE_W) * img.width)));
  const y = Math.min(img.height - 1, Math.max(0, Math.trunc((baseY / BASE_H) * img.height)));
  return getRawPixel(img, x, y);
}

// =====================================================================
// 畫面狀態與逐格卡牌像素偵測
// =====================================================================

function isPurpleBar(r: number, g: number, b: number): boolean {
  return r > 175 && b > 215 && g < 165 && b > g + 70;
}

function isLevelBadge(r: number, g: number, b: number): boolean {
  const isBlueBadge = b > 170 && g > 130 && b > r + 75;
  const isPurpleBadge = r > 105 && b > 120 && b > g + 35;
  return isBlueBadge || isPurpleBadge;
}

function isHomeScreenVisible(img: RawImage | null): boolean {
  if (!img) return false;
  const [r1, g1, b1] = px(img, 259, 1000);
  const [r2, g2, b2] = px(img, 180, 1150);
  return r1 > 220 && g1 > 175 && b1 < 50 && r2 > 220 && g2 > 165 && b2 < 50;
}

function isFindNowModalVisible(img: RawImage | null): boolean {
  if (!img) return false;
  const [r, g, b] = px(img, 1700, 798);
  const [mr, mg, mb] = px(img, 1320, 340);
  return g > 190 && r > 120 && g > b + 80 && mr > 215 && mg > 210 && mb > 195;
}

function isReturnHomeVisible(img: RawImage | null): boolean {
  if (!img) return false;
  const greenPts: readonly Point[] = [
    [1215, 1026],
    [1235, 1026],
    [1405, 1026],
    [1425, 1026],
    [1320, 990],
  ];
  const isGreen = greenPts.every(([x, y]) => {
    const [r, g, b] = px(img, x, y);
    return g > 175 && r > 90 && b < 100 && g > b + 80;
  });
  if (!isGreen) return false;
  const [br, bg, bb] = px(img, 1320, 1150);
  return br < 25 && bg < 25 && bb < 25;
}

function isStarBonusOkVisible(img: RawImage | null): boolean {
  // 檢查「勝利之星獎勵！」彈窗綠色「確定」按鈕 (避開中央白字/黑邊，檢查左右綠翼與下緣)
  if (!img || isHomeScreenVisible(img) || isReturnHomeVisible(img)) return false;
  const greenPts: readonly Point[] = [
    [1200, 945],
    [1230, 945],
    [1410, 945],
    [1440, 945],
    [1320, 985],
  ];
  return greenPts.every(([x, y]) => {
    const [r, g, b] = px(img, x, y);
    return g > 175 && r > 90 && b < 100 && g > b + 80;
  });
}

function findModalCloseX(img: RawImage | null): Point | null {
  if (!img) return null;
  const xsHit: number[] = [];
  const ysHit: number[] = [];
  for (let by = 70; by < 270; by += 12) {
    for (let bx = 1850; bx < 2320; bx += 12) {
      const [r, g, b] = px(img, bx, by);
      if (r > 205 && g < 60 && b < 60) {
        xsHit.push(bx);
        ysHit.push(by);
      }
    }
  }
  if (xsHit.length >= 4) {
    const cx = xsHit.reduce((a, v) => a + v, 0) / xsHit.length;
    const cy = ysHit.reduce((a, v) => a + v, 0) / ysHit.length;
    return [cx / BASE_W, cy / BASE_H];
  }
  return null;
}

function isPortraitColored(img: RawImage, cx: number): boolean {
  let maxSat = 0;
  for (const dx of [-20, 0, 20]) {
    for (const dy of [1060, 1080, 1100, 1120]) {
      const [r, g, b] = px(img, cx + dx, dy);
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (sat > maxSat) maxSat = sat;
    }
  }
  return maxSat >= 70;
}

function isHeroBadgeAlive(img: RawImage): boolean {
  if (!isPortraitColored(img, HERO_BASE_X)) return false;
  for (const [hx, hy] of [
    [410, 1150],
    [400, 1180],
  ] as const) {
    const [r, g, b] = px(img, hx, hy);
    if (isLevelBadge(r, g, b) || (r < 55 && g < 55 && b < 55)) {
      return true;
    }
  }
  return false;
}

function isHeroDeployedAlive(img: RawImage | null): boolean {
  if (!img || !isHeroBadgeAlive(img)) return false;
  const [rh, gh, bh] = px(img, 410, 970);
  const [ra, ga, ba] = px(img, 410, 950);
  const [rb, gb, bb] = px(img, HERO_BASE_X, 982);
  const hasHp = gh > 170 && gh > rh + 40 && bh < 60;
  const hasAbilityBar = ba > 180 && (ra > 150 || ga > 130);
  const hasBlackDivider = rb < 20 && gb < 20 && bb < 20;
  return hasBlackDivider && (hasHp || hasAbilityBar);
}

function isHeroUndeployed(img: RawImage | null): boolean {
  if (!img || !isHeroBadgeAlive(img) || isHeroDeployedAlive(img)) return false;
  const [, sg, sb] = px(img, 485, 1170);
  const [br, bg, bb] = px(img, HERO_BASE_X, 1190);
  const hasSwap = sg > 165 && sg > sb + 60 && sb < 120;
  const hasBlackShadow = br < 25 && bg < 25 && bb < 25;
  const isBlueBottom = [1188, 1190, 1192].some((y) => {
    const [r, g, b] = px(img, HERO_BASE_X, y);
    return b > 200 && g > 125 && b > r + 80;
  });
  return hasSwap || hasBlackShadow || isBlueBottom;
}

function isWitchAlive(img: RawImage | null, idx: number): boolean {
  if (!img || idx < 0 || idx >= WITCH_BASE_XS.length) return false;
  const cx = WITCH_BASE_XS[idx];
  if (!isPortraitColored(img, cx)) return false;
  for (const [dx, dy] of [
    [-25, 1170],
    [-32, 1165],
    [-18, 1175],
    [-25, 1160],
  ] as const) {
    const [r, g, b] = px(img, cx + dx, dy);
    if (isLevelBadge(r, g, b) || Math.max(r, g, b) < 35) {
      return true;
    }
  }
  return false;
}

function isWitchUndeployed(img: RawImage | null, idx: number): boolean {
  if (!img || idx < 0 || idx >= WITCH_BASE_XS.length) return false;
  if (!isWitchAlive(img, idx)) return false;
  const cx = WITCH_BASE_XS[idx];
  const isBlueBottom = [1188, 1190, 1192].some((y) => {
    const [br, bg, bb] = px(img, cx, y);
    return bb > 200 && bg > 125 && bb > br + 80;
  });
  const [pr, pg, pb] = px(img, cx + 27, 1020);
  const isLowPurple = isPurpleBar(pr, pg, pb);
  const isLowDarkBlue = pr < 45 && pg < 65 && pb > 55 && pb > pr + 20;
  const [, sg, sb] = px(img, cx + 10, 1170);
  const hasSwap = sg > 165 && sg > sb + 70 && sb < 120;
  return isBlueBottom || isLowPurple || isLowDarkBlue || hasSwap;
}

function isWitchAbilityReady(img: RawImage | null, idx: number): boolean {
  if (!img || idx < 0 || idx >= WITCH_BASE_XS.length) return false;
  if (!isWitchAlive(img, idx)) return false;
  const pxX = WITCH_BASE_XS[idx] + 27;
  const [tr, tg, tb] = px(img, pxX, 975);
  const [lr, lg, lb] = px(img, pxX, 1020);
  return isPurpleBar(tr, tg, tb) && !isPurpleBar(lr, lg, lb);
}

function getUndeployedWitches(img: RawImage | null, maxSlots: number): number[] {
  if (!img) return [];
  const res: number[] = [];
  for (let i = 0; i < maxSlots; i++) {
    if (isWitchUndeployed(img, i)) res.push(i);
  }
  return res;
}

function isStage1Ready(img: RawImage | null): boolean {
  if (!img) return false;
  return isHeroUndeployed(img) || getUndeployedWitches(img, 6).length >= 2;
}

function isStage2Ready(img: RawImage | null): boolean {
  if (!img) return false;
  return isWitchUndeployed(img, 6) || isWitchUndeployed(img, 7);
}

// =====================================================================
// 地圖偵測：找出紅色禁止部署線，在紅線外側的地磚/洞穴地面上計算下兵點
// =====================================================================

function isRedLinePx(r: number, g: number, b: number): boolean {
  return r > 125 && r - g > 55 && r - b > 65;
}

function isTilePx(r: number, g: number, b: number): boolean {
  return g > 88 && b > r + 8 && g > r + 15;
}

function isCaveGroundPx(r: number, g: number, b: number): boolean {
  return !isRedLinePx(r, g, b) && r < 135 && g < 140 && b < 145;
}

function filterContinuousRows(rows: Point[], minRun = 6): Point[] {
  const runs: Point[][] = [];
  let cur: Point[] = [];
  for (const [x, y] of rows) {
    if (cur.length > 0) {
      const [prevX, prevY] = cur[cur.length - 1];
      if (y - prevY > MAP_SCAN_STEP_Y || Math.abs(x - prevX) > 12) {
        runs.push(cur);
        cur = [];
      }
    }
    cur.push([x, y]);
  }
  if (cur.length > 0) runs.push(cur);
  const filtered: Point[] = [];
  for (const run of runs) {
    if (run.length >= minRun) {
      filtered.push(...run);
    }
  }
  return filtered;
}

function detectRedLineRows(img: RawImage | null, stage2Cave = false): Point[] {
  if (!img) return [];
  const sx = img.width / BASE_W;
  const sy = img.height / BASE_H;

  const scan = (groundFn: (r: number, g: number, b: number) => boolean): Point[] => {
    const found: Point[] = [];
    for (let by = MAP_SCAN_Y[0]; by < MAP_SCAN_Y[1]; by += MAP_SCAN_STEP_Y) {
      const y = Math.trunc(by * sy);
      for (let bx = MAP_SCAN_X[0]; bx < MAP_SCAN_X[1]; bx++) {
        const x = Math.trunc(bx * sx);
        const [r, g, b] = getRawPixel(img, x, y);
        if (!isRedLinePx(r, g, b)) continue;
        let outside = 0;
        for (const d of [8, 14, 20]) {
          const [or, og, ob] = getRawPixel(img, Math.max(0, x - Math.trunc(d * sx)), y);
          if (groundFn(or, og, ob)) outside++;
        }
        if (outside >= 2) {
          found.push([bx, by]);
          break;
        }
      }
    }
    return filterContinuousRows(found);
  };

  const rows = scan(isTilePx);
  if (stage2Cave && rows.length < 12) {
    const caveRows = scan(isCaveGroundPx);
    if (caveRows.length > rows.length) return caveRows;
  }
  return rows;
}

function minPointByX(rows: readonly Point[]): Point {
  let best = rows[0];
  for (let i = 1; i < rows.length; i++) {
    const p = rows[i];
    if (p[0] < best[0] || (p[0] === best[0] && p[1] < best[1])) {
      best = p;
    }
  }
  return best;
}

function detectDeployPoints(img: RawImage | null, distPx = 42, stage2Cave = false): Point[] | null {
  const rows = detectRedLineRows(img, stage2Cave);
  if (rows.length < 12) return null;
  const [rxMin, yVertex] = minPointByX(rows);
  let baseX = rxMin - distPx;
  if (baseX < MAP_SCAN_X[0]) {
    baseX = Math.max(80, rxMin - distPx);
  }
  const points: Point[] = [];
  for (const [dy, extraOut] of [
    [0, 0],
    [-30, 12],
    [30, 12],
  ] as const) {
    const pxX = Math.max(80, baseX - extraOut);
    const pxY = Math.min(MAP_SCAN_Y[1], Math.max(MAP_SCAN_Y[0], yVertex + dy));
    points.push([pxX / BASE_W, pxY / BASE_H]);
  }
  return points.length > 0 ? points : null;
}

async function waitAndDetectDeployPoints(
  serial: string | undefined,
  firstImg: RawImage | null = null,
  timeoutSec = 2.5,
  stage2Cave = false,
  fallbackPts: readonly Point[] = COORDS_RATIO.deployPoints,
): Promise<readonly [readonly Point[], readonly Point[]]> {
  let img = firstImg;
  const t0 = nowSec();
  while (true) {
    const rows = detectRedLineRows(img, stage2Cave);
    if (rows.length >= 12) {
      const mainPts = detectDeployPoints(img, 42, stage2Cave);
      const retryPts = detectDeployPoints(img, 56, stage2Cave);
      if (mainPts) {
        const [rx, ry] = minPointByX(rows);
        const ptsText = mainPts.map(([x, y]) => `(${Math.trunc(x * BASE_W)},${Math.trunc(y * BASE_H)})`).join(", ");
        console.log(`  -> [地圖偵測] 紅線西角位於 (${rx}, ${ry})，下兵點: ${ptsText}`);
        return [mainPts, retryPts ?? mainPts];
      }
    }
    if (nowSec() - t0 >= timeoutSec) break;
    await delay(150);
    img = captureScreenRaw(serial);
  }
  console.log("  -> [地圖偵測] 未偵測到紅線，改用備用下兵點。");
  return [fallbackPts, fallbackPts];
}

// =====================================================================
// 點擊與批次下兵指令 (使用單次 input tap 避免誤觸鏡頭拖曳或連點誤開技能)
// =====================================================================

function makeTapCmd(ratioXY: Point, screenWH: ScreenSize, jitterPx = 5): string {
  const [w, h] = screenWH;
  const cx = Math.trunc(ratioXY[0] * w) + randInt(-jitterPx, jitterPx);
  const cy = Math.trunc(ratioXY[1] * h) + randInt(-jitterPx, jitterPx);
  return `input tap ${cx} ${cy}`;
}

function fastTap(
  ratioXY: Point,
  screenWH: ScreenSize,
  serial?: string,
  label = "",
  jitterPx = 5,
): void {
  const cmdStr = makeTapCmd(ratioXY, screenWH, jitterPx);
  if (label) {
    console.log(`    -> [Tap] ${label}: ${cmdStr}`);
  }
  runAdb(["shell", cmdStr], serial);
}

function deployTroopsBatch(
  screenWH: ScreenSize,
  serial: string | undefined,
  options: {
    deployHero?: boolean;
    witchIndices?: readonly number[];
    pointOffset?: number;
    deployPts?: readonly Point[];
  } = {},
): void {
  const deployHero = options.deployHero ?? true;
  const witchIndices = options.witchIndices ?? [0, 1, 2, 3, 4, 5];
  const pointOffset = options.pointOffset ?? 0;
  const deployPts = options.deployPts && options.deployPts.length > 0 ? options.deployPts : COORDS_RATIO.deployPoints;

  if (!deployHero && witchIndices.length === 0) return;

  const cmds: string[] = [];

  if (deployHero) {
    const ptHero = deployPts[pointOffset % deployPts.length];
    cmds.push(makeTapCmd(COORDS_RATIO.slotHero, screenWH, 5));
    cmds.push("sleep 0.08");
    cmds.push(makeTapCmd(ptHero, screenWH, 6));
    cmds.push("sleep 0.08");
  }

  for (const idx of witchIndices) {
    const slotRatio = COORDS_RATIO.slotWitches[idx];
    const pt = deployPts[(idx + pointOffset) % deployPts.length];
    cmds.push(makeTapCmd(slotRatio, screenWH, 5));
    cmds.push("sleep 0.08");
    cmds.push(makeTapCmd(pt, screenWH, 6));
    cmds.push("sleep 0.08");
  }

  const heroLabel = deployHero ? "英雄" : "";
  const witchStr = witchIndices.length > 0 ? `女巫[${witchIndices.map((i) => i + 1).join(",")}]` : "";
  const joinStr = heroLabel && witchStr ? " + " : "";
  console.log(`    -> [極速下兵] 部署 ${heroLabel}${joinStr}${witchStr}...`);
  runAdb(["shell", cmds.join("; ")], serial);
}

function triggerAbilitiesSmart(
  img: RawImage | null,
  screenWH: ScreenSize,
  serial: string | undefined,
  stage: 1 | 2 = 1,
): void {
  const maxWitches = stage === 1 ? 6 : 8;
  const cmds: string[] = [];
  const triggeredNames: string[] = [];

  if (!img) {
    cmds.push(makeTapCmd(COORDS_RATIO.slotHero, screenWH, 5));
    for (let i = 0; i < maxWitches; i++) {
      cmds.push("sleep 0.04");
      cmds.push(makeTapCmd(COORDS_RATIO.slotWitches[i], screenWH, 5));
    }
    runAdb(["shell", cmds.join("; ")], serial);
    return;
  }

  if (isHeroDeployedAlive(img)) {
    cmds.push(makeTapCmd(COORDS_RATIO.slotHero, screenWH, 5));
    triggeredNames.push("英雄");
  }

  for (let i = 0; i < maxWitches; i++) {
    if (isWitchAbilityReady(img, i)) {
      if (cmds.length > 0) cmds.push("sleep 0.04");
      cmds.push(makeTapCmd(COORDS_RATIO.slotWitches[i], screenWH, 5));
      triggeredNames.push(`女巫${i + 1}`);
    }
  }

  // 保底：若精準像素偵測未匹配到亮起技能，改點所有已下場格子
  if (cmds.length === 0) {
    if (!isHeroUndeployed(img)) {
      cmds.push(makeTapCmd(COORDS_RATIO.slotHero, screenWH, 5));
      triggeredNames.push("英雄(保底)");
    }
    for (let i = 0; i < maxWitches; i++) {
      if (!isWitchUndeployed(img, i)) {
        if (cmds.length > 0) cmds.push("sleep 0.04");
        cmds.push(makeTapCmd(COORDS_RATIO.slotWitches[i], screenWH, 5));
        triggeredNames.push(`女巫${i + 1}(保底)`);
      }
    }
  }

  if (cmds.length > 0) {
    console.log(`    -> [智慧技能] 觸發 ${triggeredNames.join(", ")} 技能`);
    runAdb(["shell", cmds.join("; ")], serial);
  }
}

// =====================================================================
// 主戰鬥迴圈
// =====================================================================

async function runBattleLoop(rounds: number, maxBattleSec = 260, serial?: string): Promise<void> {
  console.log("===================================================================");
  console.log("  CoC 夜世界 (Builder Base) 暗夜女巫自動打星腳本 (TypeScript 版)");
  console.log("===================================================================");
  console.log("  -> 等待 ADB 裝置連線...");

  try {
    execFileSync("adb", buildAdbArgs(["wait-for-device"], serial), {
      timeout: 10_000,
      stdio: "ignore",
    });
  } catch {
    console.log("\n[!] 等待 ADB 裝置逾時 (10 秒)！目前 `adb devices` 狀態：");
    console.log(runAdb(["devices"]) || "(無輸出)");
    console.log("    請確認手機 USB / 無線偵錯已連線且已授權，必要時可先執行：adb kill-server && adb devices");
    process.exit(1);
  }

  const screenWH = getScreenLandscapeSize(serial);
  console.log(`  -> 螢幕橫向解析度 : ${screenWH[0]} x ${screenWH[1]}`);
  console.log("  -> 智慧畫面偵測   : 啟用 (Raw RGBA Buffer + 逐格檢查補兵)");
  console.log(`  -> 預計執行場數   : ${rounds} 場 (按 Ctrl+C 可隨時停止)`);
  console.log("===================================================================");

  // 若啟動時剛好停在上一場「回營」結算畫面，先自動點回營
  const initImg = captureScreenRaw(serial);
  if (isReturnHomeVisible(initImg)) {
    console.log("  -> 偵測到目前停在結算畫面，先點擊『回營』回到夜世界村莊...");
    fastTap(COORDS_RATIO.returnHomeBtn, screenWH, serial, "回營 (Return Home)");
    await delay(2500);
  }

  for (let r = 1; r <= rounds; r++) {
    console.log(`\n==================== [第 ${r} / ${rounds} 場對戰] ====================`);

    // Step 1: 確認在夜世界主畫面或進攻彈窗，自動關閉擋路彈窗
    const tReady = nowSec();
    while (nowSec() - tReady < 60) {
      const img = captureScreenRaw(serial);
      if (isHomeScreenVisible(img) || isFindNowModalVisible(img)) break;
      if (isReturnHomeVisible(img)) {
        fastTap(COORDS_RATIO.returnHomeBtn, screenWH, serial, "回營 (Return Home)");
        await delay(1500);
        continue;
      }
      if (isStarBonusOkVisible(img)) {
        fastTap(COORDS_RATIO.starBonusOkBtn, screenWH, serial, "關閉獎勵彈窗");
        await delay(1000);
        continue;
      }
      const closeXY = findModalCloseX(img);
      if (closeXY) {
        fastTap(closeXY, screenWH, serial, "關閉首頁彈窗 (X)");
        await delay(800);
        continue;
      }
      await delay(500);
    }

    const preImg = captureScreenRaw(serial);
    let modalOpened = isFindNowModalVisible(preImg);
    if (!modalOpened) {
      console.log("[Step 1] 點擊左下角『戰鬥』...");
      fastTap(COORDS_RATIO.attackBtn, screenWH, serial, "戰鬥 (Attack)");

      const tWait = nowSec();
      while (nowSec() - tWait < 5) {
        await delay(250);
        const img = captureScreenRaw(serial);
        if (isFindNowModalVisible(img)) {
          modalOpened = true;
          break;
        }
        if (isHomeScreenVisible(img) && nowSec() - tWait >= 1.1) {
          fastTap(COORDS_RATIO.attackBtn, screenWH, serial, "重試點擊戰鬥");
        }
      }
    }

    if (!modalOpened) {
      console.log("  -> [防誤觸] 未偵測到『開始進攻』彈窗，取消本輪點擊以免誤觸首頁。");
      continue;
    }

    // Step 2: 點擊「立即尋找！」
    console.log("[Step 2] 點擊『立即尋找！』...");
    fastTap(COORDS_RATIO.findNowBtn, screenWH, serial, "立即尋找！");

    // Step 3: 智慧等待白雲散開進入第一階段戰場
    console.log("[Step 3] 偵測對手配對與載入地圖中...");
    let battleImg: RawImage | null = null;
    let stage1Entered = false;
    await delay(1200);
    const tLoad = nowSec();
    while (nowSec() - tLoad < 14) {
      const img = captureScreenRaw(serial);
      if (isFindNowModalVisible(img)) {
        fastTap(COORDS_RATIO.findNowBtn, screenWH, serial, "重試立即尋找！");
        await delay(1000);
        continue;
      }
      if (isStage1Ready(img)) {
        battleImg = img;
        stage1Entered = true;
        console.log("  -> [智慧偵測] 戰場載入完成！立刻執行第一階段下兵！");
        break;
      }
      await delay(200);
    }

    if (!stage1Entered) {
      console.log("  -> [防誤觸] 未進入戰場畫面，取消下兵以免誤觸首頁。");
      continue;
    }

    // 偵測地圖紅線並計算下兵點
    let [stagePts, retryPts] = await waitAndDetectDeployPoints(serial, battleImg);

    // 第一階段全下 (強制下英雄 + 1~6 號女巫)
    deployTroopsBatch(screenWH, serial, {
      deployHero: true,
      witchIndices: [0, 1, 2, 3, 4, 5],
      pointOffset: 0,
      deployPts: stagePts,
    });
    let lastDeployTs = nowSec();

    // Step 4: 高頻智慧監控戰鬥進度
    const startTs = nowSec();
    let stage: 1 | 2 = 1;
    let stage1AllDeployedSeen = false;
    let stage2AllDeployedSeen = false;
    let battleEndedCleanly = false;
    let lastAbilityTs = nowSec();
    let retryCount = 0;
    const MAX_DEPLOY_RETRIES = 4;

    console.log("[Step 4] 高頻監控戰鬥進度中 (自動補放漏兵、偵測二階段、智慧開技能、秒回營)...");
    while (nowSec() - startTs < maxBattleSec) {
      await delay(350);
      const img = captureScreenRaw(serial);

      // A. 檢查結算「回營」或已回到村莊/獎勵彈窗
      if (isReturnHomeVisible(img)) {
        await delay(250);
        const confirmImg = captureScreenRaw(serial);
        if (isReturnHomeVisible(confirmImg)) {
          console.log("  -> [智慧偵測] 戰鬥結束！偵測到『回營』按鈕！");
          battleEndedCleanly = true;
          break;
        }
      }
      if (isHomeScreenVisible(img) || isStarBonusOkVisible(img) || findModalCloseX(img) !== null) {
        console.log("  -> [智慧偵測] 偵測到已返回村莊或結算彈窗，結束本場戰鬥監控！");
        battleEndedCleanly = true;
        break;
      }

      // B. 檢查是否進入第二階段
      const stage2ByReappear =
        stage1AllDeployedSeen &&
        img !== null &&
        nowSec() - startTs >= 10 &&
        (isHeroUndeployed(img) || getUndeployedWitches(img, 8).length >= 1);

      if (stage === 1 && (isStage2Ready(img) || stage2ByReappear)) {
        await delay(250);
        const confirmS2 = captureScreenRaw(serial);
        if (
          confirmS2 !== null &&
          !isReturnHomeVisible(confirmS2) &&
          !isHomeScreenVisible(confirmS2) &&
          !isStarBonusOkVisible(confirmS2) &&
          findModalCloseX(confirmS2) === null &&
          (isStage2Ready(confirmS2) ||
            (stage1AllDeployedSeen &&
              (isHeroUndeployed(confirmS2) || getUndeployedWitches(confirmS2, 8).length >= 1)))
        ) {
          console.log("  -> [智慧偵測] 第一階段 100% 三星！已進入第二階段，等待地圖載入並偵測紅線...");
          stage = 2;
          retryCount = 0;

          await delay(600);
          const stage2Img = captureScreenRaw(serial) ?? confirmS2;
          [stagePts, retryPts] = await waitAndDetectDeployPoints(
            serial,
            stage2Img,
            2.5,
            true,
            COORDS_RATIO.stage2DeployPoints,
          );
          if (retryPts === stagePts) {
            retryPts = COORDS_RATIO.stage2DeployPoints;
          }

          const latestImg = captureScreenRaw(serial) ?? stage2Img;
          if (isReturnHomeVisible(latestImg) || isHomeScreenVisible(latestImg)) {
            battleEndedCleanly = true;
            break;
          }
          let stage2UndepWitches = getUndeployedWitches(latestImg, 8);
          if (stage2UndepWitches.length === 0) {
            stage2UndepWitches = [6, 7];
          }
          const deployHeroStage2 =
            isHeroUndeployed(latestImg) ||
            (isPortraitColored(latestImg, HERO_BASE_X) && !isHeroDeployedAlive(latestImg));

          deployTroopsBatch(screenWH, serial, {
            deployHero: deployHeroStage2,
            witchIndices: stage2UndepWitches,
            pointOffset: 0,
            deployPts: stagePts,
          });
          lastDeployTs = nowSec();
          lastAbilityTs = nowSec();
          continue;
        }
      }

      // C. 逐格檢查漏放單位並補放
      const stageAllDeployed = stage === 1 ? stage1AllDeployedSeen : stage2AllDeployedSeen;
      if (
        img !== null &&
        !stageAllDeployed &&
        retryCount < MAX_DEPLOY_RETRIES &&
        nowSec() - lastDeployTs >= 1.2
      ) {
        const maxSlots = stage === 1 ? 6 : 8;
        const heroUndep = isHeroUndeployed(img);
        const witchesUndep = getUndeployedWitches(img, maxSlots);
        if (!heroUndep && witchesUndep.length === 0) {
          if (stage === 1) stage1AllDeployedSeen = true;
          else stage2AllDeployedSeen = true;
        } else {
          retryCount++;
          const heroMsg = heroUndep ? "英雄 " : "";
          const witchMsg = witchesUndep.length > 0 ? `女巫[${witchesUndep.map((i) => i + 1).join(",")}]` : "";
          console.log(
            `  -> [自動補兵] 偵測到尚未下場單位 (${heroMsg}${witchMsg})，換位置補放！(${retryCount}/${MAX_DEPLOY_RETRIES})`,
          );
          let activePts: readonly Point[];
          if (retryCount % 3 === 1) activePts = retryPts;
          else if (retryCount % 3 === 2) activePts = stagePts;
          else activePts = stage === 2 ? COORDS_RATIO.stage2DeployPoints : COORDS_RATIO.deployPoints;

          deployTroopsBatch(screenWH, serial, {
            deployHero: heroUndep,
            witchIndices: witchesUndep,
            pointOffset: retryCount,
            deployPts: activePts,
          });
          lastDeployTs = nowSec();
          if (nowSec() - lastAbilityTs >= 4.5) {
            triggerAbilitiesSmart(img, screenWH, serial, stage);
            lastAbilityTs = nowSec();
          }
          continue;
        }
      }

      // D. 每 4.5 秒智慧觸發一次就緒的英雄與女巫技能
      if (nowSec() - lastAbilityTs >= 4.5) {
        triggerAbilitiesSmart(img, screenWH, serial, stage);
        lastAbilityTs = nowSec();
      }
    }

    // Step 5: 點擊「回營」回到村莊並關閉獎勵/首頁彈窗
    if (!battleEndedCleanly) {
      console.log("[Step 5] 戰鬥監控逾時，持續等待『回營』或回到村莊畫面...");
      const tWaitEnd = nowSec();
      while (nowSec() - tWaitEnd < 120) {
        const img = captureScreenRaw(serial);
        if (isHomeScreenVisible(img) || isReturnHomeVisible(img)) break;
        await delay(500);
      }
    }

    const imgAfter = captureScreenRaw(serial);
    if (isReturnHomeVisible(imgAfter)) {
      console.log("[Step 5] 點擊『回營 (Return Home)』返回夜世界村莊...");
      fastTap(COORDS_RATIO.returnHomeBtn, screenWH, serial, "回營 (Return Home)");
      await delay(1500);
    }

    const tHome = nowSec();
    while (nowSec() - tHome < 15) {
      const img = captureScreenRaw(serial);
      if (isHomeScreenVisible(img)) break;
      if (isReturnHomeVisible(img)) {
        fastTap(COORDS_RATIO.returnHomeBtn, screenWH, serial);
      } else if (isStarBonusOkVisible(img)) {
        fastTap(COORDS_RATIO.starBonusOkBtn, screenWH, serial, "關閉獎勵彈窗");
        await delay(800);
      } else {
        const closeXY = findModalCloseX(img);
        if (closeXY) {
          fastTap(closeXY, screenWH, serial, "關閉首頁彈窗 (X)");
          await delay(800);
        }
      }
      await delay(250);
    }
  }

  console.log("\n===================================================================");
  console.log(`  已完成全部 ${rounds} 場夜世界暗夜女巫自動打星！`);
  console.log("===================================================================");
}

// =====================================================================
// CLI 進入點
// =====================================================================

function printHelp(): void {
  console.log(`用法: node coc_night_witch_bot.ts [選項]

CoC 夜世界 (Builder Base) 暗夜女巫自動打星腳本 (TypeScript 版)

選項:
  -n, --rounds <次數>    要連續執行的對戰場數 (預設: 15)
  -s, --serial <序號>    指定 ADB 裝置序號 (例如 192.168.50.176:46725)
      --max-sec <秒數>   單場最長等待秒數 (預設: 260)
  -h, --help             顯示說明`);
}

async function main(): Promise<void> {
  process.on("SIGINT", () => {
    console.log("\n[!] 已收到 Ctrl+C，腳本安全停止。");
    process.exit(0);
  });

  const { values } = parseArgs({
    options: {
      rounds: { type: "string", short: "n", default: "15" },
      serial: { type: "string", short: "s" },
      "max-sec": { type: "string", default: "260" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    printHelp();
    return;
  }

  const rounds = Number.parseInt(values.rounds ?? "15", 10);
  const maxSec = Number.parseInt(values["max-sec"] ?? "260", 10);
  if (!Number.isFinite(rounds) || rounds <= 0) {
    console.error("[!] --rounds 必須為正整數");
    process.exit(1);
  }
  if (!Number.isFinite(maxSec) || maxSec <= 0) {
    console.error("[!] --max-sec 必須為正整數");
    process.exit(1);
  }

  await runBattleLoop(rounds, maxSec, values.serial);
}

main().catch((err: unknown) => {
  console.error("[!] 腳本執行發生未預期錯誤:", err);
  process.exit(1);
});
