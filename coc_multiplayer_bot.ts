#!/usr/bin/env node
/**
 * Clash of Clans (CoC) 家鄉多人遊戲 (Home Village Multiplayer) 自動打星/刷資源腳本 (TypeScript 版)
 * 已針對 OPPO CPH2723 (2640x1216) 實機校準，並依目前主力陣容設計下兵與法術節奏。
 *
 * 特色：
 * - 零外部相依 (Pure Node.js 24+ 原生執行 TypeScript，不需 npm install 或任何影像套件)
 * - 直接零拷貝解析 `adb exec-out screencap` 原始 RGBA Buffer，像素偵測極速
 * - 完整支援一般戰鬥 / 排位戰、選獎勵彈窗自動選金幣/聖水、西南安全平鋪線 (+東南備用線)、四王技能與法術節奏
 * - ADB 指令皆具逾時保護，戰鬥後期全卡耗盡自動降頻監控省電降溫
 *
 * 目前對應陣容 (9 格底部牌組，由左至右)：
 *   [0] 飛龍 (Dragon x14)           -> 西南崖邊外圍一字平鋪推進
 *   [1] 氣球兵 (Balloon x8)         -> 緊跟飛龍後方平鋪探黑雷/拆外圈防禦
 *   [2] 攻城機器 (飛艇 / 攻城戰車)   -> 進攻線正中央直線推向大本營
 *   [3] 野蠻人之王 (King)           -> 左翼清邊坦傷
 *   [4] 弓箭女皇 (Queen, 巨箭)      -> 角落落地約 1 秒即射巨箭貫穿防空/吹風機
 *   [5] 大守護者 (Warden, 空中)     -> 跟隨飛龍主力中央，約 6.5 秒開無敵+治療書卷
 *   [6] 亡靈王子 (Minion Prince)    -> 主力中右翼空中協同拆防禦
 *   [7] 狂暴法術 (Rage x3)          -> 外環切入、核心爆發與收尾推進依序施放
 *   [8] 冰凍法術 (Freeze x5)        -> 連續凍結核心防禦 (防空/單頭塔/投石/大本)
 *
 * 執行方式：
 *   node coc_multiplayer_bot.ts -n 15
 *   node coc_multiplayer_bot.ts -n 20 -m ranked -s 192.168.50.176:46725 --max-sec 210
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
type BattleMode = "normal" | "ranked";

interface RawImage {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
  readonly headerOffset: number;
}

interface ButtonCluster {
  readonly cx: number;
  readonly cy: number;
  readonly area: number;
}

// =====================================================================
// 以 OPPO CPH2723 (2640 x 1216) 實機量測之基準比例座標
// =====================================================================

const BASE_W = 2640;
const BASE_H = 1216;

// 9 格底部牌組中心 X 與點擊 Y (實測左起依序為：飛龍, 氣球, 攻城, 蠻王, 女王, 永王, 亡靈王子, 狂暴, 冰凍)
const CARD_XS: readonly number[] = [469, 632, 826, 997, 1160, 1323, 1487, 1670, 1833];
const CARD_TAP_Y = 1095;

const SLOT_DRAGON = 0;
const SLOT_BALLOON = 1;
const SLOT_SIEGE = 2;
const SLOT_KING = 3;
const SLOT_QUEEN = 4;
const SLOT_WARDEN = 5;
const SLOT_PRINCE = 6;
const SLOT_RAGE = 7;
const SLOT_FREEZE = 8;
const HERO_SLOTS: readonly number[] = [SLOT_KING, SLOT_QUEEN, SLOT_WARDEN, SLOT_PRINCE];

const HERO_NAMES: Readonly<Record<number, string>> = {
  [SLOT_KING]: "蠻王",
  [SLOT_QUEEN]: "女王",
  [SLOT_WARDEN]: "大守護者",
  [SLOT_PRINCE]: "亡靈王子",
};

// 西南側實測 100% 外圈草地安全下兵線 (靠左側崖邊 (95,470) -> (460,805)，完全避開滿格陣型紅線與所有 UI 按鈕)
const SW_SAFE_DEPLOY_LINE: readonly Point[] = Array.from({ length: 14 }, (_, i): Point => [
  (95 + Math.trunc((i * (460 - 95)) / 13)) / BASE_W,
  (470 + Math.trunc((i * (805 - 470)) / 13)) / BASE_H,
]);

// 補兵用更靠外側的安全線 (往外推至 (80,480) -> (430,815)，確保 100% 在紅線外)
const SW_OUTER_RETRY_LINE: readonly Point[] = Array.from({ length: 14 }, (_, i): Point => [
  (80 + Math.trunc((i * (430 - 80)) / 13)) / BASE_W,
  (480 + Math.trunc((i * (815 - 480)) / 13)) / BASE_H,
]);

// 東南側備用外圍安全線 (若西南側極端地形擋兵，第 3 次補兵改從東南外圈放完)
const SE_BACKUP_DEPLOY_LINE: readonly Point[] = Array.from({ length: 14 }, (_, i): Point => [
  (2440 + Math.trunc((i * (2080 - 2440)) / 13)) / BASE_W,
  (460 + Math.trunc((i * (715 - 460)) / 13)) / BASE_H,
]);

// 核心法術落點 (配合西南 -> 中央東北推進路線)
const CORE_SPELL_PTS = {
  entryRage: [780 / BASE_W, 560 / BASE_H] as Point,
  coreRage: [1180 / BASE_W, 470 / BASE_H] as Point,
  deepRage: [1500 / BASE_W, 410 / BASE_H] as Point,
  freezePts: [
    [960 / BASE_W, 515 / BASE_H],
    [1180 / BASE_W, 465 / BASE_H],
    [1360 / BASE_W, 430 / BASE_H],
    [1120 / BASE_W, 560 / BASE_H],
    [1460 / BASE_W, 490 / BASE_H],
  ] as readonly Point[],
} as const;

const COORDS_RATIO = {
  // 1. 首頁左下角「戰鬥」按鈕
  attackBtn: [259 / BASE_W, 1080 / BASE_H] as Point,

  // 2. 進攻選單「尋找對戰目標」按鈕 (一般戰鬥 vs 排位戰)
  normalFindBtn: [450 / BASE_W, 865 / BASE_H] as Point,
  rankedFindBtn: [1057 / BASE_W, 865 / BASE_H] as Point,

  // 2.5 「我的軍隊」確認視窗右下角綠色「攻擊！」按鈕
  attackConfirmBtn: [2172 / BASE_W, 1102 / BASE_H] as Point,

  // 3. 9 格卡牌正中央座標
  cards: CARD_XS.map((x): Point => [x / BASE_W, CARD_TAP_Y / BASE_H]),

  // 4. 結算畫面正下方綠色「回營」按鈕 (預設中心)
  returnHomeBtn: [1320 / BASE_W, 1026 / BASE_H] as Point,

  // 5. 每日勝利之星獎勵彈窗「確定」按鈕 (實測綠框 x=1166..1478, y=888..1004)
  starBonusOkBtn: [1320 / BASE_W, 946 / BASE_H] as Point,
} as const;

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
// 畫面狀態與卡牌狀態偵測
// =====================================================================

function isHomeScreenVisible(img: RawImage | null): boolean {
  /** 檢查是否在家鄉村莊主畫面 (左下角亮黃色『戰鬥』按鈕未受彈窗遮暗) */
  if (!img) return false;
  const [r1, g1, b1] = px(img, 259, 1000);
  const [r2, g2, b2] = px(img, 180, 1150);
  return r1 > 220 && g1 > 175 && b1 < 50 && r2 > 220 && g2 > 165 && b2 < 50;
}

function isAttackMenuVisible(img: RawImage | null): boolean {
  /**
   * 檢查是否已開啟左側『多人遊戲』(一般戰鬥 / 排位戰) 進攻選單。
   * 僅檢查左側『一般戰鬥』黃色按鈕 + 左下綠色『編輯軍隊』按鈕，避免『排位戰』
   * 在錦標賽報名期變藍色或次數用完變灰色時誤判。
   */
  if (!img) return false;
  const upperPts: readonly Point[] = [
    [250, 830],
    [650, 830],
  ];
  const lowerPts: readonly Point[] = [
    [250, 905],
    [650, 905],
  ];
  const upperOk = upperPts.every(([x, y]) => {
    const [r, g, b] = px(img, x, y);
    return r > 235 && g > 190 && b < 100;
  });
  const lowerOk = lowerPts.every(([x, y]) => {
    const [r, g, b] = px(img, x, y);
    return r > 225 && g > 140 && g < 205 && b < 70;
  });
  if (!(upperOk && lowerOk)) return false;
  const [, g1, b1] = px(img, 350, 1125);
  const [, g2, b2] = px(img, 390, 1165);
  return g1 > 195 && g1 > b1 + 60 && g2 > 180 && g2 > b2 + 80;
}

function isArmyConfirmVisible(img: RawImage | null): boolean {
  /** 檢查是否停在『我的軍隊』確認視窗 (右下角綠色『攻擊！』按鈕 + 右上紅 X + 木質面板) */
  if (!img) return false;
  const greenPts: readonly Point[] = [
    [2060, 1080],
    [2300, 1080],
    [2170, 1070],
  ];
  const greenOk = greenPts.every(([x, y]) => {
    const [r, g, b] = px(img, x, y);
    return g > 200 && r > 120 && g > b + 75;
  });
  if (!greenOk) return false;
  const [xr, xg, xb] = px(img, 2335, 95);
  const [wr, wg, wb] = px(img, 1900, 350);
  return xr > 220 && xr - xg > 100 && xr - xb > 100 && wr > 60 && wr < 140 && wr > wg && wg > wb;
}

function isBattleScreenVisible(img: RawImage | null): boolean {
  /** 檢查是否在偵查或戰鬥畫面 (左下角紅色『放棄 / 結束戰鬥』按鈕上下純紅邊緣，避開白色文字) */
  if (!img) return false;
  const redPts: readonly Point[] = [
    [170, 885],
    [270, 880],
    [370, 885],
    [170, 930],
    [270, 935],
    [370, 930],
  ];
  return redPts.every(([x, y]) => {
    const [r, g, b] = px(img, x, y);
    return r > 190 && g < 120 && b < 120;
  });
}

function detectReturnHomeBtn(img: RawImage | null): Point | null {
  /**
   * 檢查結算畫面正下方綠色『回營』按鈕是否出現。
   * 若出現則回傳按鈕比例座標；未出現回傳 null。
   */
  if (!img || isBattleScreenVisible(img) || isHomeScreenVisible(img)) return null;
  for (const by of [1026, 1048, 1065, 1005]) {
    const wings: readonly Point[] = [
      [1215, by],
      [1235, by],
      [1405, by],
      [1425, by],
    ];
    const isGreen = wings.every(([x, y]) => {
      const [r, g, b] = px(img, x, y);
      return g > 175 && r > 90 && b < 100 && g > b + 80;
    });
    if (isGreen) {
      const [br, bg, bb] = px(img, 1320, Math.min(1190, by + 124));
      if (br < 35 && bg < 35 && bb < 35) {
        return [1320 / BASE_W, by / BASE_H];
      }
    }
  }
  return null;
}

function isReturnHomeVisible(img: RawImage | null): boolean {
  return detectReturnHomeBtn(img) !== null;
}

function isStarBonusOkVisible(img: RawImage | null): boolean {
  /** 檢查每日勝利之星獎勵彈窗綠色『確定』按鈕 (避開中央文字，檢查左右綠翼與下緣) */
  if (!img || isBattleScreenVisible(img) || isHomeScreenVisible(img) || isReturnHomeVisible(img)) {
    return false;
  }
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

function scoreElixirOrGoldRegion(
  img: RawImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): readonly [number, number] {
  /** 統計指定區域內的『聖水 (洋紅紫)』與『金幣 (金黃)』像素數量。 */
  let elixirCnt = 0;
  let goldCnt = 0;
  const startY = Math.max(0, y0);
  const endY = Math.min(BASE_H, y1);
  const startX = Math.max(0, x0);
  const endX = Math.min(BASE_W, x1);
  for (let by = startY; by < endY; by += 10) {
    for (let bx = startX; bx < endX; bx += 10) {
      const [r, g, b] = px(img, bx, by);
      // 聖水：高紅高藍、低綠
      if (r > 185 && b > 185 && g < 120 && r - g > 75 && b - g > 75) {
        elixirCnt += 1;
      } else if (r > 215 && g > 160 && g < 235 && b < 80 && r - b > 135) {
        // 金幣：高紅中高綠、低藍
        goldCnt += 1;
      }
    }
  }
  return [elixirCnt, goldCnt];
}

function findGreenButtonClusters(img: RawImage): ButtonCluster[] {
  /** 掃描畫面中下方 (x: 420..2220, y: 620..1040) 的綠色確認/選擇按鈕群聚。 */
  const hits: Point[] = [];
  for (let by = 620; by < 1040; by += 16) {
    for (let bx = 420; bx < 2220; bx += 16) {
      const [r, g, b] = px(img, bx, by);
      if (g > 175 && r > 80 && b < 105 && g > b + 75) {
        hits.push([bx, by]);
      }
    }
  }
  if (hits.length === 0) return [];

  // 依 X 座標分群 (按鈕間距通常 > 120px)
  hits.sort((a, b) => a[0] - b[0]);
  const clusters: Point[][] = [];
  for (const pt of hits) {
    const lastCluster = clusters[clusters.length - 1];
    if (!lastCluster || pt[0] - lastCluster[lastCluster.length - 1][0] > 90) {
      clusters.push([pt]);
    } else {
      lastCluster.push(pt);
    }
  }

  const result: ButtonCluster[] = [];
  for (const cl of clusters) {
    if (cl.length >= 12) {
      const cx = Math.trunc(cl.reduce((acc, p) => acc + p[0], 0) / cl.length);
      const cy = Math.trunc(cl.reduce((acc, p) => acc + p[1], 0) / cl.length);
      result.push({ cx, cy, area: cl.length });
    }
  }
  return result;
}

function isScreenDimmedByModal(img: RawImage): boolean {
  /** 檢查畫面四個角落是否被彈窗半透明黑底壓暗 (排除白雲載入畫面與一般亮色村莊) */
  const corners: readonly Point[] = [
    [80, 80],
    [2560, 80],
    [80, 1150],
    [2560, 1150],
  ];
  let darkCount = 0;
  for (const [x, y] of corners) {
    const [r, g, b] = px(img, x, y);
    if (r < 95 && g < 95 && b < 95) {
      darkCount += 1;
    }
  }
  return darkCount >= 3;
}

function scoreCenterRewardCards(
  img: RawImage,
  maxY: number,
  minScore: number,
): { score: number; kind: string; tx: number; ty: number; zname: string }[] {
  const zones: readonly (readonly [string, number, number, number, number])[] = [
    ["左卡", 540, 320, 1020, maxY],
    ["中卡", 1080, 320, 1560, maxY],
    ["右卡", 1620, 320, 2100, maxY],
  ];
  const scored: { score: number; kind: string; tx: number; ty: number; zname: string }[] = [];
  for (const [zname, x0, y0, x1, y1] of zones) {
    const [eCnt, gCnt] = scoreElixirOrGoldRegion(img, x0, y0, x1, y1);
    const score = Math.max(eCnt, gCnt);
    if (score >= minScore) {
      scored.push({
        score,
        kind: eCnt >= gCnt ? "聖水" : "金幣",
        tx: Math.trunc((x0 + x1) / 2),
        ty: Math.trunc((y0 + y1) / 2),
        zname,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

async function handleRewardSelectionPopup(
  img: RawImage | null,
  screenWH: ScreenSize,
  serial?: string,
): Promise<boolean> {
  /**
   * 偵測『中間獎勵 / 選獎勵』彈窗，自動優先選擇『金幣』或『聖水』並點擊確認/領取。
   * 支援三種版型：
   *   A) 每個獎勵卡下方各有獨立綠色按鈕 (2~4 顆並排綠鈕) -> 直接點聖水/金幣對應的那顆綠鈕
   *   B) 上方有多個獎勵卡、下方共用一顆置中綠色確認鈕 -> 先點聖水/金幣卡片，再點下方綠鈕
   *   C) 尚未選擇卡片前確認鈕為灰色 (無綠鈕) 或直接點卡片領取 -> 偵測中央金幣/聖水卡片點擊，
   *      點完後若下方出現綠色確認鈕再自動補點確認
   */
  if (
    !img ||
    isHomeScreenVisible(img) ||
    isAttackMenuVisible(img) ||
    isArmyConfirmVisible(img) ||
    isBattleScreenVisible(img) ||
    isReturnHomeVisible(img)
  ) {
    return false;
  }

  const buttons = findGreenButtonClusters(img);

  // 版型 A：多顆並排綠色選擇/領取按鈕
  if (buttons.length >= 2) {
    let bestBtn: Point | null = null;
    let bestScore = 0;
    let bestKind = "";
    for (const { cx, cy } of buttons) {
      const [eCnt, gCnt] = scoreElixirOrGoldRegion(img, cx - 150, cy - 340, cx + 150, cy - 35);
      const score = Math.max(eCnt, gCnt);
      if (score > bestScore) {
        bestScore = score;
        bestBtn = [cx, cy];
        bestKind = eCnt >= gCnt ? "聖水" : "金幣";
      }
    }
    if (bestBtn !== null && bestScore >= 12) {
      fastTap([bestBtn[0] / BASE_W, bestBtn[1] / BASE_H], screenWH, serial, `選擇獎勵 (${bestKind})`);
      await delay(800);
      return true;
    }
  }

  // 版型 B：下方單一置中綠色按鈕 + 上方左/中/右多張獎勵卡 (排除單純的星數獎勵確認視窗)
  if (buttons.length === 1) {
    const { cx: bx, cy: by } = buttons[0];
    if (bx >= 1050 && bx <= 1590 && by >= 760) {
      const scored = scoreCenterRewardCards(img, by - 70, 18);
      if (scored.length >= 2 || (scored.length === 1 && !isStarBonusOkVisible(img))) {
        const top = scored[0];
        fastTap([top.tx / BASE_W, top.ty / BASE_H], screenWH, serial, `點選獎勵卡片 (${top.zname}: ${top.kind})`);
        await delay(450);
        fastTap([bx / BASE_W, by / BASE_H], screenWH, serial, `確認領取 (${top.kind})`);
        await delay(800);
        return true;
      }
    }
  }

  // 版型 C：彈窗壓暗背景且目前無綠色按鈕 (例如確認鈕預設灰色，或直接點擊卡片領取)
  if (buttons.length === 0 && isScreenDimmedByModal(img)) {
    const scored = scoreCenterRewardCards(img, 820, 18);
    if (scored.length >= 2 || (scored.length === 1 && scored[0].score >= 28)) {
      const top = scored[0];
      fastTap([top.tx / BASE_W, top.ty / BASE_H], screenWH, serial, `點選中間獎勵 (${top.zname}: ${top.kind})`);
      await delay(500);
      const afterImg = captureScreenRaw(serial);
      if (afterImg) {
        const confirmBtns = findGreenButtonClusters(afterImg);
        if (confirmBtns.length === 1) {
          const { cx: bx, cy: by } = confirmBtns[0];
          fastTap([bx / BASE_W, by / BASE_H], screenWH, serial, `確認領取獎勵 (${top.kind})`);
          await delay(800);
        }
      }
      return true;
    }
  }

  return false;
}

function ensureAdbConnected(serial?: string, timeoutMs = 15_000): boolean {
  try {
    execFileSync("adb", buildAdbArgs(["wait-for-device"], serial), {
      timeout: timeoutMs,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function detectReloadDialogBtn(img: RawImage | null): Point | null {
  /**
   * 偵測長時間掛機時可能出現的『與伺服器中斷連線 / 重新載入 / 您還在嗎？』中央單一確認按鈕
   * (背景壓暗、非主畫面/戰鬥/選單/回營，且中央 x=1080..1560, y=640..850 僅有一顆綠色或亮色按鈕)
   */
  if (
    !img ||
    isHomeScreenVisible(img) ||
    isAttackMenuVisible(img) ||
    isArmyConfirmVisible(img) ||
    isBattleScreenVisible(img) ||
    isReturnHomeVisible(img) ||
    !isScreenDimmedByModal(img)
  ) {
    return null;
  }
  const btns = findGreenButtonClusters(img);
  if (btns.length === 1) {
    const { cx, cy } = btns[0];
    if (cx >= 1080 && cx <= 1560 && cy >= 640 && cy <= 850) {
      return [cx / BASE_W, cy / BASE_H];
    }
  }
  return null;
}

function findModalCloseX(img: RawImage | null): Point | null {
  /** 偵測首頁彈窗右上角紅色 X 關閉鈕 (排除戰鬥、進攻選單與我的軍隊確認視窗) */
  if (!img || isBattleScreenVisible(img) || isAttackMenuVisible(img) || isArmyConfirmVisible(img)) {
    return null;
  }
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
    const cx = xsHit.reduce((acc, v) => acc + v, 0) / xsHit.length;
    const cy = ysHit.reduce((acc, v) => acc + v, 0) / ysHit.length;
    return [cx / BASE_W, cy / BASE_H];
  }
  return null;
}

function portraitMaxSaturation(img: RawImage, cx: number): number {
  let maxSat = 0;
  for (const dx of [-25, 0, 25]) {
    for (const dy of [1060, 1085, 1110, 1135]) {
      const [r, g, b] = px(img, cx + dx, dy);
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (sat > maxSat) maxSat = sat;
    }
  }
  return maxSat;
}

function isCardAvailable(img: RawImage | null, slotIdx: number): boolean {
  /**
   * 檢查第 slotIdx (0..8) 格是否仍有可用兵力/法術或尚未開技能的英雄：
   * 實測用完 (x0) 或技能已用/陣亡之卡牌頭像會變成純灰階 (maxSat == 0)；可用卡牌為彩色 (maxSat >= 45)。
   */
  if (!img || slotIdx < 0 || slotIdx >= CARD_XS.length) return false;
  return portraitMaxSaturation(img, CARD_XS[slotIdx]) >= 45;
}

function isHeroDeployed(img: RawImage, slotIdx: number): boolean {
  /**
   * 實測家鄉英雄下場後，卡牌正上方 y=968 會出現一條橫跨整張卡的深灰黑血條上框
   * (5 個取樣點皆為中性深灰: max <= 75 且 max - min <= 12)；
   * 未下場時 y=968 是草地、建築或藍色裝備圖示，完全不會符合。
   */
  const cx = CARD_XS[slotIdx];
  let darkNeutralHits = 0;
  for (const dx of [-50, -25, 0, 25, 50]) {
    const [r, g, b] = px(img, cx + dx, 968);
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    if (maxC <= 75 && maxC - minC <= 12) {
      darkNeutralHits += 1;
    }
  }
  return darkNeutralHits >= 4;
}

function isHeroUndeployed(img: RawImage | null, slotIdx: number): boolean {
  if (!img || !HERO_SLOTS.includes(slotIdx)) return false;
  return isCardAvailable(img, slotIdx) && !isHeroDeployed(img, slotIdx);
}

function isHeroAliveAbilityReady(img: RawImage | null, slotIdx: number): boolean {
  /**
   * 檢查家鄉英雄 (slot 3..6) 是否『已上場存活且技能尚未開啟』：
   * - 頭像區仍為彩色 (maxSat >= 45；已開技能或陣亡則變純灰階)
   * - 卡牌上方已出現血條黑框 (isHeroDeployed)
   */
  if (!img || !HERO_SLOTS.includes(slotIdx)) return false;
  return isCardAvailable(img, slotIdx) && isHeroDeployed(img, slotIdx);
}

// =====================================================================
// 安全下兵線取得 (使用實機校準之西南外圍草地線，避免誤判紅色屋頂點進紅線)
// =====================================================================

function getSafeDeployLine(useOuterRetry = false): readonly Point[] {
  return useOuterRetry ? SW_OUTER_RETRY_LINE : SW_SAFE_DEPLOY_LINE;
}

// =====================================================================
// 點擊與軍隊部署輔助
// =====================================================================

function makeTapCmd(ratioXY: Point, screenWH: ScreenSize, jitterPx = 5): string {
  const [w, h] = screenWH;
  const cx = Math.trunc(ratioXY[0] * w) + randInt(-jitterPx, jitterPx);
  const cy = Math.trunc(ratioXY[1] * h) + randInt(-jitterPx, jitterPx);
  return `input tap ${cx} ${cy}`;
}

function fastTap(ratioXY: Point, screenWH: ScreenSize, serial?: string, label = "", jitterPx = 5): void {
  const cmdStr = makeTapCmd(ratioXY, screenWH, jitterPx);
  if (label) {
    console.log(`    -> [Tap] ${label}: ${cmdStr}`);
  }
  runAdb(["shell", cmdStr], serial);
}

function buildSlotTapCmds(
  slotIdx: number,
  points: readonly Point[],
  screenWH: ScreenSize,
  delaySec = 0.06,
): string[] {
  if (points.length === 0) return [];
  const cmds: string[] = [makeTapCmd(COORDS_RATIO.cards[slotIdx], screenWH, 5)];
  for (let i = 0; i < points.length; i++) {
    const waitSec = i === 0 ? Math.max(0.16, delaySec) : delaySec;
    cmds.push(`sleep ${waitSec.toFixed(2)}`);
    cmds.push(makeTapCmd(points[i], screenWH, 6));
  }
  return cmds;
}

function deploySlotPoints(
  slotIdx: number,
  points: readonly Point[],
  screenWH: ScreenSize,
  serial?: string,
  delaySec = 0.06,
  label = "",
): void {
  const cmds = buildSlotTapCmds(slotIdx, points, screenWH, delaySec);
  if (cmds.length === 0) return;
  if (label) {
    console.log(`    -> [下兵] ${label} (${points.length} 點)`);
  }
  runAdb(["shell", cmds.join("; ")], serial);
}

function deployOpeningWave(
  deployLine: readonly Point[],
  screenWH: ScreenSize,
  serial: string | undefined,
  img: RawImage | null,
): void {
  /**
   * 合併批次快速部署開戰第一波 (僅 2 次 ADB 呼叫，大幅縮短前後進場落差)：
   *   批次 1) 蠻王左翼清邊 + 女王角落落地約 0.9 秒立即發射巨箭貫穿陣型
   *   批次 2) 飛龍 (x14) + 氣球 (x8) 一字平鋪 + 攻城機器 / 大守護者 / 亡靈王子緊跟中央
   */
  const n = deployLine.length;
  const leftPt = deployLine[Math.max(0, Math.trunc(n / 5))];
  const cornerPt = deployLine[0];
  const midPt = deployLine[Math.trunc(n / 2)];
  const princePt = deployLine[Math.min(n - 1, Math.trunc(n / 2) + 1)];
  const balloonPts: Point[] = Array.from({ length: 8 }, (_, i) =>
    deployLine[Math.min(n - 1, Math.trunc((i * (n - 1)) / 7))],
  );

  // 批次 1：雙王清邊 + 女王角落落地即射巨箭
  const heroBatch: string[] = [];
  const heroLabels: string[] = [];
  if (!img || isCardAvailable(img, SLOT_KING)) {
    heroBatch.push(...buildSlotTapCmds(SLOT_KING, [leftPt], screenWH, 0.06));
    heroLabels.push("蠻王");
  }
  if (!img || isCardAvailable(img, SLOT_QUEEN)) {
    if (heroBatch.length > 0) heroBatch.push("sleep 0.08");
    heroBatch.push(...buildSlotTapCmds(SLOT_QUEEN, [cornerPt], screenWH, 0.06));
    heroBatch.push("sleep 0.90");
    heroBatch.push(makeTapCmd(COORDS_RATIO.cards[SLOT_QUEEN], screenWH, 5));
    heroLabels.push("女王+巨箭");
  }
  if (heroBatch.length > 0) {
    console.log(`    -> [極速開戰 #1] ${heroLabels.join(" + ")}`);
    runAdb(["shell", heroBatch.join("; ")], serial, 15_000);
  }

  // 批次 2：飛龍、氣球平鋪 + 攻城、永王、亡靈王子同步跟進
  const mainBatch: string[] = [];
  const mainLabels: string[] = [];
  if (!img || isCardAvailable(img, SLOT_DRAGON)) {
    mainBatch.push(...buildSlotTapCmds(SLOT_DRAGON, deployLine, screenWH, 0.06));
    mainLabels.push(`飛龍(${deployLine.length})`);
  }
  if (!img || isCardAvailable(img, SLOT_BALLOON)) {
    if (mainBatch.length > 0) mainBatch.push("sleep 0.08");
    mainBatch.push(...buildSlotTapCmds(SLOT_BALLOON, balloonPts, screenWH, 0.06));
    mainLabels.push(`氣球(${balloonPts.length})`);
  }
  if (!img || isCardAvailable(img, SLOT_SIEGE)) {
    if (mainBatch.length > 0) mainBatch.push("sleep 0.08");
    mainBatch.push(...buildSlotTapCmds(SLOT_SIEGE, [midPt], screenWH, 0.06));
    mainLabels.push("攻城");
  }
  if (!img || isCardAvailable(img, SLOT_WARDEN)) {
    if (mainBatch.length > 0) mainBatch.push("sleep 0.08");
    mainBatch.push(...buildSlotTapCmds(SLOT_WARDEN, [midPt], screenWH, 0.06));
    mainLabels.push("大守護者");
  }
  if (!img || isCardAvailable(img, SLOT_PRINCE)) {
    if (mainBatch.length > 0) mainBatch.push("sleep 0.08");
    mainBatch.push(...buildSlotTapCmds(SLOT_PRINCE, [princePt], screenWH, 0.06));
    mainLabels.push("亡靈王子");
  }
  if (mainBatch.length > 0) {
    console.log(`    -> [極速開戰 #2] ${mainLabels.join(" + ")}`);
    runAdb(["shell", mainBatch.join("; ")], serial, 25_000);
  }
}

function sweepRemainingTroops(
  img: RawImage | null,
  deployLine: readonly Point[],
  screenWH: ScreenSize,
  serial?: string,
): void {
  /** 合併單次批次補放尚有剩餘數量 (頭像仍為彩色) 的飛龍、氣球、攻城機器或未上場英雄 */
  if (!img || !isBattleScreenVisible(img)) return;
  const midPt = deployLine[Math.trunc(deployLine.length / 2)];
  const leftPt = deployLine[Math.max(0, Math.trunc(deployLine.length / 5))];
  const cornerPt = deployLine[0];
  const princePt = deployLine[Math.min(deployLine.length - 1, Math.trunc(deployLine.length / 2) + 1)];
  const evenPts = deployLine.filter((_, i) => i % 2 === 0);
  const oddPts = deployLine.filter((_, i) => i % 2 === 1);

  const batch: string[] = [];
  const labels: string[] = [];
  const appendBatch = (slotIdx: number, pts: readonly Point[], label: string): void => {
    if (batch.length > 0) batch.push("sleep 0.08");
    batch.push(...buildSlotTapCmds(slotIdx, pts, screenWH, 0.06));
    labels.push(label);
  };

  if (isCardAvailable(img, SLOT_DRAGON)) {
    appendBatch(SLOT_DRAGON, evenPts, "飛龍");
  }
  if (isCardAvailable(img, SLOT_BALLOON)) {
    appendBatch(SLOT_BALLOON, oddPts, "氣球");
  }
  if (isCardAvailable(img, SLOT_SIEGE)) {
    appendBatch(SLOT_SIEGE, [midPt], "攻城");
  }
  const heroPts: Readonly<Record<number, Point>> = {
    [SLOT_KING]: leftPt,
    [SLOT_QUEEN]: cornerPt,
    [SLOT_WARDEN]: midPt,
    [SLOT_PRINCE]: princePt,
  };
  for (const slotIdx of HERO_SLOTS) {
    if (isHeroUndeployed(img, slotIdx)) {
      appendBatch(slotIdx, [heroPts[slotIdx] ?? midPt], HERO_NAMES[slotIdx] ?? `英雄${slotIdx}`);
    }
  }

  if (batch.length > 0) {
    console.log(`    -> [批次補兵] ${labels.join(" + ")}`);
    runAdb(["shell", batch.join("; ")], serial, 20_000);
  }
}

function hasAnyMainTroopDeployed(img: RawImage | null): boolean {
  /** 確認主力兵種或英雄確實已下場，避免還沒下兵就先把狂暴/冰凍丟光 */
  if (!img) return true;
  if (!isCardAvailable(img, SLOT_DRAGON) || !isCardAvailable(img, SLOT_BALLOON)) return true;
  return HERO_SLOTS.some((slotIdx) => isHeroAliveAbilityReady(img, slotIdx));
}

function areAllCardsExhausted(img: RawImage | null): boolean {
  /** 檢查仍在戰鬥畫面且全部兵種、法術與英雄技能皆已耗盡 (全變灰)，用於戰鬥後期降頻截圖省電 */
  if (!img || !isBattleScreenVisible(img)) return false;
  for (let i = 0; i < CARD_XS.length; i++) {
    if (isCardAvailable(img, i)) return false;
  }
  return true;
}

function triggerHeroAbilities(
  img: RawImage | null,
  screenWH: ScreenSize,
  serial?: string,
  slots: readonly number[] = HERO_SLOTS,
): void {
  /** 只點擊『已上場存活且技能尚未施放』的英雄卡牌 */
  if (img && !isBattleScreenVisible(img)) return;
  const cmds: string[] = [];
  const triggered: string[] = [];
  for (const slotIdx of slots) {
    if (!img || isHeroAliveAbilityReady(img, slotIdx)) {
      if (cmds.length > 0) cmds.push("sleep 0.05");
      cmds.push(makeTapCmd(COORDS_RATIO.cards[slotIdx], screenWH, 5));
      triggered.push(HERO_NAMES[slotIdx] ?? `英雄${slotIdx}`);
    }
  }
  if (cmds.length > 0) {
    console.log(`    -> [英雄技能] 開啟 ${triggered.join(", ")}`);
    runAdb(["shell", cmds.join("; ")], serial);
  }
}

// =====================================================================
// 主戰鬥迴圈
// =====================================================================

async function runMultiplayerLoop(
  rounds: number,
  mode: BattleMode = "normal",
  maxBattleSec = 210,
  serial?: string,
): Promise<void> {
  console.log("===================================================================");
  console.log("  CoC 家鄉多人遊戲自動打星/刷資源腳本 (TypeScript 飛龍氣球戰車四王流)");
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
    process.exit(1);
  }

  const screenWH = getScreenLandscapeSize(serial);
  const findBtnRatio = mode === "ranked" ? COORDS_RATIO.rankedFindBtn : COORDS_RATIO.normalFindBtn;
  const modeLabel = mode === "ranked" ? "排位戰" : "一般戰鬥";

  console.log(`  -> 螢幕橫向解析度 : ${screenWH[0]} x ${screenWH[1]}`);
  console.log(`  -> 對戰模式       : ${modeLabel}`);
  console.log("  -> 智慧畫面偵測   : 啟用 (Node.js 零拷貝 Raw Screencap)");
  console.log(`  -> 預計執行場數   : ${rounds} 場 (按 Ctrl+C 可隨時停止)`);
  console.log("===================================================================");

  const sessionStartTs = nowSec();
  let completedRounds = 0;
  let consecutiveFails = 0;
  const maxConsecutiveFails = 5;

  while (completedRounds < rounds) {
    if (consecutiveFails >= maxConsecutiveFails) {
      console.log(`\n[!] 連續 ${maxConsecutiveFails} 次無法正常進入對戰，為避免異常卡住，腳本安全停止。`);
      break;
    }
    const roundStartTs = nowSec();
    console.log(`\n==================== [第 ${completedRounds + 1} / ${rounds} 場多人對戰] ====================`);

    // Step 1: 確認在家鄉主畫面、進攻選單或我的軍隊確認視窗，關閉任何擋路彈窗 (含斷線重連與 ADB 瞬斷自癒)
    const tReady = nowSec();
    let nullFrames = 0;
    while (nowSec() - tReady < 60) {
      const img = captureScreenRaw(serial);
      if (!img) {
        nullFrames += 1;
        if (nullFrames >= 5) {
          console.log("  -> [ADB 自癒] 連續截圖失敗，等待 ADB 裝置重新連線...");
          ensureAdbConnected(serial, 15_000);
          nullFrames = 0;
        }
        await delay(500);
        continue;
      }
      nullFrames = 0;
      if (
        isHomeScreenVisible(img) ||
        isAttackMenuVisible(img) ||
        isArmyConfirmVisible(img) ||
        isBattleScreenVisible(img)
      ) {
        break;
      }
      const retXY = detectReturnHomeBtn(img);
      if (retXY) {
        fastTap(retXY, screenWH, serial, "回營 (Return Home)");
        await delay(1500);
        continue;
      }
      if (await handleRewardSelectionPopup(img, screenWH, serial)) {
        continue;
      }
      if (isStarBonusOkVisible(img)) {
        fastTap(COORDS_RATIO.starBonusOkBtn, screenWH, serial, "關閉星數獎勵彈窗");
        await delay(1000);
        continue;
      }
      const reloadXY = detectReloadDialogBtn(img);
      if (reloadXY) {
        fastTap(reloadXY, screenWH, serial, "重新載入 / 斷線重連");
        await delay(3000);
        continue;
      }
      const closeXY = findModalCloseX(img);
      if (closeXY) {
        fastTap(closeXY, screenWH, serial, "關閉彈窗 (X)");
        await delay(800);
        continue;
      }
      await delay(500);
    }

    let curImg = captureScreenRaw(serial);
    if (!isBattleScreenVisible(curImg)) {
      if (!isAttackMenuVisible(curImg) && !isArmyConfirmVisible(curImg)) {
        console.log("[Step 1] 點擊左下角『戰鬥』...");
        fastTap(COORDS_RATIO.attackBtn, screenWH, serial, "戰鬥 (Attack)");

        let menuOpened = false;
        const tWait = nowSec();
        while (nowSec() - tWait < 5) {
          await delay(250);
          const img = captureScreenRaw(serial);
          if (isAttackMenuVisible(img) || isArmyConfirmVisible(img)) {
            menuOpened = true;
            curImg = img;
            break;
          }
          if (isHomeScreenVisible(img) && nowSec() - tWait >= 1.1) {
            fastTap(COORDS_RATIO.attackBtn, screenWH, serial, "重試點擊戰鬥");
          }
        }

        if (!menuOpened) {
          consecutiveFails += 1;
          console.log(`  -> [防誤觸] 未偵測到『進攻選單』，略過本次重試 (連續失敗 ${consecutiveFails}/${maxConsecutiveFails})。`);
          continue;
        }
      }

      // Step 2: 若在進攻選單，先點「尋找對戰目標」進入「我的軍隊」確認視窗
      if (!isArmyConfirmVisible(curImg)) {
        console.log(`[Step 2] 點擊『${modeLabel} - 尋找對戰目標』...`);
        fastTap(findBtnRatio, screenWH, serial, "尋找對戰目標");

        const tConfirm = nowSec();
        while (nowSec() - tConfirm < 6) {
          await delay(250);
          const img = captureScreenRaw(serial);
          if (isArmyConfirmVisible(img) || isBattleScreenVisible(img)) {
            curImg = img;
            break;
          }
          if (isAttackMenuVisible(img) && nowSec() - tConfirm >= 1.2) {
            fastTap(findBtnRatio, screenWH, serial, "重試尋找對戰目標");
          }
        }
      }

      // Step 2.5: 在「我的軍隊」確認視窗點擊右下角綠色「攻擊！」正式開始配對
      if (!isBattleScreenVisible(curImg)) {
        if (!isArmyConfirmVisible(curImg)) {
          consecutiveFails += 1;
          console.log(`  -> [防誤觸] 未進入『我的軍隊』確認視窗，略過本次重試 (連續失敗 ${consecutiveFails}/${maxConsecutiveFails})。`);
          continue;
        }
        console.log("[Step 2.5] 點擊『我的軍隊 -> 攻擊！』開始配對...");
        fastTap(COORDS_RATIO.attackConfirmBtn, screenWH, serial, "攻擊！(Attack!)");
      }
    }

    // Step 3: 等待進入敵方村莊偵查/戰鬥畫面
    console.log("[Step 3] 配對對手中，等待地圖載入...");
    let battleImg: RawImage | null = null;
    let battleEntered = false;
    await delay(1500);
    const tLoad = nowSec();
    while (nowSec() - tLoad < 25) {
      const img = captureScreenRaw(serial);
      if (isArmyConfirmVisible(img)) {
        fastTap(COORDS_RATIO.attackConfirmBtn, screenWH, serial, "重試點擊攻擊！");
        await delay(1200);
        continue;
      }
      if (isAttackMenuVisible(img)) {
        fastTap(findBtnRatio, screenWH, serial, "重試尋找對戰目標");
        await delay(1200);
        continue;
      }
      if (isBattleScreenVisible(img)) {
        battleImg = img;
        battleEntered = true;
        console.log("  -> [智慧偵測] 已進入對手村莊，開始部署軍隊！");
        break;
      }
      await delay(250);
    }

    if (!battleEntered) {
      consecutiveFails += 1;
      console.log(`  -> [防誤觸] 未進入戰場畫面，略過本次重試 (連續失敗 ${consecutiveFails}/${maxConsecutiveFails})。`);
      continue;
    }
    consecutiveFails = 0;

    // 使用實機校準之西南外圍安全下兵線 (完全避開紅線與屋頂誤判)
    const deployLine = getSafeDeployLine(false);
    const retryDeployLine = getSafeDeployLine(true);
    const firstPt = deployLine[0];
    const lastPt = deployLine[deployLine.length - 1];
    console.log(
      `  -> [下兵路線] 西南安全平鋪線: (${Math.trunc(firstPt[0] * BASE_W)},${Math.trunc(firstPt[1] * BASE_H)}) -> ` +
        `(${Math.trunc(lastPt[0] * BASE_W)},${Math.trunc(lastPt[1] * BASE_H)})`,
    );

    // 第一波依陣容完整部署：雙王清邊 -> 飛龍/氣球一字平鋪 -> 攻城/永王/亡靈王子跟進
    deployOpeningWave(deployLine, screenWH, serial, battleImg);
    const battleStartTs = nowSec();

    // 補檢查一次是否仍有未下完的飛龍/氣球/英雄
    await delay(500);
    const checkImg = captureScreenRaw(serial);
    sweepRemainingTroops(checkImg, retryDeployLine, screenWH, serial);

    // Step 4: 依戰鬥時間節奏施放法術、女王巨箭、永王無敵與四王技能，並監控結算「回營」
    console.log("[Step 4] 監控戰鬥進度中 (女王巨箭、永王無敵+治療、3狂暴/5冰凍法術)...");
    let queenArrowDone = false;
    let rage1Done = false;
    let wardenTomeDone = false;
    let rage2Done = false;
    let rage3Done = false;
    let heroBurstDone = false;
    let freezeCount = 0;
    let lastFreezeTs = 0;
    let lastSpellCleanupTs = 0;
    let spellCleanupIdx = 0;
    let lastAbilityTs = battleStartTs;
    let sweepRetries = 0;
    let lastSweepTs = battleStartTs;
    let battleEndedCleanly = false;
    let troopsConfirmed = hasAnyMainTroopDeployed(checkImg);
    let allExhausted = false;

    const freezeTargets = CORE_SPELL_PTS.freezePts;

    while (nowSec() - battleStartTs < maxBattleSec) {
      await delay(allExhausted ? 1500 : 400);
      const img = captureScreenRaw(serial);

      // A. 檢查戰鬥是否已結束 (出現「回營」或已回到家鄉/彈窗)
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
        console.log("  -> [智慧偵測] 偵測到已返回村莊或結算彈窗，結束本場監控！");
        battleEndedCleanly = true;
        break;
      }
      if (img && !isBattleScreenVisible(img) && isScreenDimmedByModal(img)) {
        await delay(300);
        const confirmModalImg = captureScreenRaw(serial);
        if (confirmModalImg && !isBattleScreenVisible(confirmModalImg) && isScreenDimmedByModal(confirmModalImg)) {
          console.log("  -> [智慧偵測] 偵測到中間獎勵或結算彈窗，提前切入 Step 5 處理！");
          battleEndedCleanly = true;
          break;
        }
      }

      if (!allExhausted && troopsConfirmed && nowSec() - battleStartTs >= 18.0 && areAllCardsExhausted(img)) {
        allExhausted = true;
        console.log("  -> [省電監控] 兵力、法術與英雄技能已全數耗盡，切換為低頻監控結算...");
      }
      if (allExhausted) {
        continue;
      }

      if (!troopsConfirmed && hasAnyMainTroopDeployed(img)) {
        troopsConfirmed = true;
      }

      const elapsed = nowSec() - battleStartTs;

      // 若前 25 秒內仍有零星兵力或英雄沒放下去，最多補放 5 次 (第 3 次起切換至東南備用安全線)
      if (sweepRetries < 5 && elapsed >= 1.5 && elapsed <= 25.0 && nowSec() - lastSweepTs >= 2.0) {
        const hasPendingTroop =
          img !== null &&
          (isCardAvailable(img, SLOT_DRAGON) ||
            isCardAvailable(img, SLOT_BALLOON) ||
            isCardAvailable(img, SLOT_SIEGE) ||
            HERO_SLOTS.some((s) => isHeroUndeployed(img, s)));
        if (hasPendingTroop) {
          sweepRetries += 1;
          lastSweepTs = nowSec();
          const activeLine = sweepRetries >= 3 ? SE_BACKUP_DEPLOY_LINE : retryDeployLine;
          sweepRemainingTroops(img, activeLine, screenWH, serial);
        }
      }

      // 確認主力兵種或英雄確實已下場後，才施放法術與開英雄技，避免空場亂丟法術
      if (!troopsConfirmed) {
        continue;
      }

      // B. 2.2s：女王在角落方向對準陣型 -> 立即開啟巨箭貫穿防空/吹風機
      if (!queenArrowDone && elapsed >= 2.2) {
        queenArrowDone = true;
        triggerHeroAbilities(img, screenWH, serial, [SLOT_QUEEN]);
      }

      // C. 4.0s：飛龍與氣球切入外環 -> 施放第一瓶狂暴法術
      if (!rage1Done && elapsed >= 4.0) {
        rage1Done = true;
        if (!img || isCardAvailable(img, SLOT_RAGE)) {
          deploySlotPoints(SLOT_RAGE, [CORE_SPELL_PTS.entryRage], screenWH, serial, 0.06, "狂暴法術 #1 (進場提速)");
        }
      }

      // D. 6.5s：部隊進入防空/投石/天鷹火力區 -> 開啟大守護者無敵+治療書卷！
      if (!wardenTomeDone && elapsed >= 6.5) {
        wardenTomeDone = true;
        triggerHeroAbilities(img, screenWH, serial, [SLOT_WARDEN]);
        lastAbilityTs = nowSec();
      }

      // E. 9.5s & 15.0s：施放第二、三瓶狂暴推進核心與後排
      if (!rage2Done && elapsed >= 9.5) {
        rage2Done = true;
        if (!img || isCardAvailable(img, SLOT_RAGE)) {
          deploySlotPoints(SLOT_RAGE, [CORE_SPELL_PTS.coreRage], screenWH, serial, 0.06, "狂暴法術 #2 (核心爆發)");
        }
      }
      if (!rage3Done && elapsed >= 15.0) {
        rage3Done = true;
        if (!img || isCardAvailable(img, SLOT_RAGE)) {
          deploySlotPoints(SLOT_RAGE, [CORE_SPELL_PTS.deepRage], screenWH, serial, 0.06, "狂暴法術 #3 (後排收尾)");
        }
      }

      // F. 8.0s 起每 3.8 秒輪流施放 5 瓶冰凍法術持續凍結核心防禦
      if (elapsed >= 8.0 && freezeCount < 5 && nowSec() - lastFreezeTs >= 3.8) {
        if (!img || isCardAvailable(img, SLOT_FREEZE)) {
          const pt = freezeTargets[freezeCount % freezeTargets.length];
          freezeCount += 1;
          lastFreezeTs = nowSec();
          deploySlotPoints(SLOT_FREEZE, [pt], screenWH, serial, 0.06, `冰凍法術 #${freezeCount} (凍結核心防禦)`);
        } else {
          freezeCount = 5;
        }
      }

      // G. 13.0s：開啟蠻王與亡靈王子技能
      if (!heroBurstDone && elapsed >= 13.0) {
        heroBurstDone = true;
        triggerHeroAbilities(img, screenWH, serial, [SLOT_KING, SLOT_PRINCE]);
        lastAbilityTs = nowSec();
      }

      // H. 後續每 5 秒補檢查一次尚未開過技能且仍存活的英雄
      if (elapsed >= 18.0 && nowSec() - lastAbilityTs >= 5.0) {
        triggerHeroAbilities(img, screenWH, serial, HERO_SLOTS);
        lastAbilityTs = nowSec();
      }

      // I. 補清任何因漏點殘留的狂暴 / 冰凍法術，每 2 秒補放直到變灰 (x0)
      if (img && isBattleScreenVisible(img) && nowSec() - lastSpellCleanupTs >= 2.0) {
        const rageLeft = rage3Done && elapsed >= 17.0 && isCardAvailable(img, SLOT_RAGE);
        const freezeLeft = (freezeCount >= 5 || elapsed >= 21.0) && isCardAvailable(img, SLOT_FREEZE);
        if (rageLeft || freezeLeft) {
          lastSpellCleanupTs = nowSec();
          if (rageLeft) {
            const rPt = spellCleanupIdx % 2 === 0 ? CORE_SPELL_PTS.coreRage : CORE_SPELL_PTS.deepRage;
            deploySlotPoints(SLOT_RAGE, [rPt], screenWH, serial, 0.06, "補放剩餘狂暴法術");
          }
          if (freezeLeft) {
            const fPt = freezeTargets[spellCleanupIdx % freezeTargets.length];
            deploySlotPoints(SLOT_FREEZE, [fPt], screenWH, serial, 0.06, "補放剩餘冰凍法術");
          }
          spellCleanupIdx += 1;
        }
      }
    }

    // Step 5: 返回家鄉村莊並關閉獎勵彈窗
    if (!battleEndedCleanly) {
      console.log("[Step 5] 戰鬥監控逾時，持續等待『回營』或回到村莊畫面...");
      const tWaitEnd = nowSec();
      while (nowSec() - tWaitEnd < 90) {
        const img = captureScreenRaw(serial);
        if (isHomeScreenVisible(img) || isReturnHomeVisible(img)) break;
        await delay(500);
      }
    }

    const imgAfter = captureScreenRaw(serial);
    const retAfter = detectReturnHomeBtn(imgAfter);
    if (retAfter) {
      console.log("[Step 5] 點擊『回營 (Return Home)』返回家鄉村莊...");
      fastTap(retAfter, screenWH, serial, "回營 (Return Home)");
      await delay(1500);
    }

    const tHome = nowSec();
    while (nowSec() - tHome < 15) {
      const img = captureScreenRaw(serial);
      if (isHomeScreenVisible(img)) break;
      const retXY = detectReturnHomeBtn(img);
      if (retXY) {
        fastTap(retXY, screenWH, serial);
      } else if (await handleRewardSelectionPopup(img, screenWH, serial)) {
        // 已處理選獎勵彈窗
      } else if (isStarBonusOkVisible(img)) {
        fastTap(COORDS_RATIO.starBonusOkBtn, screenWH, serial, "關閉星數獎勵彈窗");
        await delay(800);
      } else {
        const closeXY = findModalCloseX(img);
        if (closeXY) {
          fastTap(closeXY, screenWH, serial, "關閉彈窗 (X)");
          await delay(800);
        }
      }
      await delay(250);
    }

    completedRounds += 1;
    const roundSec = nowSec() - roundStartTs;
    console.log(`  -> [場次統計] 第 ${completedRounds} / ${rounds} 場完成，耗時 ${roundSec.toFixed(1)} 秒`);
  }

  const totalSec = nowSec() - sessionStartTs;
  const avgSec = completedRounds > 0 ? totalSec / completedRounds : 0;
  console.log("\n===================================================================");
  console.log(`  已完成 ${completedRounds} / ${rounds} 場家鄉多人遊戲自動對戰！`);
  console.log(`  總耗時: ${(totalSec / 60).toFixed(1)} 分鐘 (平均 ${avgSec.toFixed(1)} 秒/場)`);
  console.log("===================================================================");
}

// =====================================================================
// CLI 進入點
// =====================================================================

function printHelp(): void {
  console.log(`用法: node coc_multiplayer_bot.ts [選項]

CoC 家鄉多人遊戲自動打星/刷資源腳本 (TypeScript 飛龍氣球戰車四王流)

選項:
  -n, --rounds <次數>    要連續執行的對戰場數 (預設: 15)
  -m, --mode <模式>      對戰模式: normal=一般戰鬥 / ranked=排位戰 (預設: normal)
  -s, --serial <序號>    指定 ADB 裝置序號 (例如 192.168.50.176:46725)
      --max-sec <秒數>   單場最長等待秒數 (預設: 210)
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
      mode: { type: "string", short: "m", default: "normal" },
      serial: { type: "string", short: "s" },
      "max-sec": { type: "string", default: "210" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    printHelp();
    return;
  }

  const rounds = Number.parseInt(values.rounds ?? "15", 10);
  const maxSec = Number.parseInt(values["max-sec"] ?? "210", 10);
  const mode = values.mode ?? "normal";

  if (!Number.isFinite(rounds) || rounds <= 0) {
    console.error("[!] --rounds 必須為正整數");
    process.exit(1);
  }
  if (!Number.isFinite(maxSec) || maxSec <= 0) {
    console.error("[!] --max-sec 必須為正整數");
    process.exit(1);
  }
  if (mode !== "normal" && mode !== "ranked") {
    console.error("[!] --mode 僅支援 normal 或 ranked");
    process.exit(1);
  }

  await runMultiplayerLoop(rounds, mode, maxSec, values.serial);
}

main().catch((err: unknown) => {
  console.error("[!] 腳本執行發生未預期錯誤:", err);
  process.exit(1);
});
