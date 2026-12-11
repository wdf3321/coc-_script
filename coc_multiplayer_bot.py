#!/usr/bin/env python3
"""
Clash of Clans (CoC) 家鄉多人遊戲 (Home Village Multiplayer) 自動打星/刷資源腳本
已針對 OPPO CPH2723 (2640x1216) 實機校準，並依目前主力陣容設計下兵與法術節奏。

目前對應陣容 (9 格底部牌組，由左至右)：
  [0] 飛龍 (Dragon x14)           -> 西北側一字平鋪推進
  [1] 氣球兵 (Balloon x8)         -> 緊跟飛龍後方平鋪探黑雷/拆外圈防禦
  [2] 攻城機器 (飛艇 / 攻城戰車)   -> 進攻線正中央直線推向大本營
  [3] 野蠻人之王 (King)           -> 左翼清邊坦傷
  [4] 弓箭女皇 (Queen, 巨箭)      -> 角落開技射巨箭貫穿防空/吹風機
  [5] 大守護者 (Warden, 空中)     -> 跟隨飛龍主力中央，約 6.5 秒開無敵+治療書卷
  [6] 亡靈王子 (Minion Prince)    -> 主力中右翼空中協同拆防禦
  [7] 狂暴法術 (Rage x3)          -> 外環切入、核心爆發與收尾推進依序施放
  [8] 冰凍法術 (Freeze x5)        -> 連續凍結核心防禦 (防空/單頭塔/投石/大本)
"""

import argparse
import io
import random
import re
import struct
import subprocess
import sys
import time
from typing import List, Optional, Tuple

try:
    from PIL import Image
    HAS_PIL = True
except ImportError:
    HAS_PIL = False


# =====================================================================
# 以 OPPO CPH2723 (2640 x 1216) 實機量測之基準比例座標
# =====================================================================
BASE_W, BASE_H = 2640, 1216

# 9 格底部牌組中心 X 與點擊 Y (實測左起依序為：飛龍, 氣球, 攻城, 蠻王, 女王, 永王, 亡靈王子, 狂暴, 冰凍)
CARD_XS = [469, 632, 826, 997, 1160, 1323, 1487, 1670, 1833]
CARD_TAP_Y = 1095

SLOT_DRAGON = 0
SLOT_BALLOON = 1
SLOT_SIEGE = 2
SLOT_KING = 3
SLOT_QUEEN = 4
SLOT_WARDEN = 5
SLOT_PRINCE = 6
SLOT_RAGE = 7
SLOT_FREEZE = 8
HERO_SLOTS = (SLOT_KING, SLOT_QUEEN, SLOT_WARDEN, SLOT_PRINCE)

# 西北側預設外圍安全下兵線 (左下 -> 右上，避開左上戰利品欄與頂部倒數字)
NW_FALLBACK_LINE = [
    (415 + int(i * (1125 - 415) / 13), 505 + int(i * (160 - 505) / 13))
    for i in range(14)
]

# 核心法術落點 (由西北切入大本營核心方向)
CORE_SPELL_PTS = {
    "entry_rage": (940 / BASE_W, 395 / BASE_H),
    "core_rage": (1180 / BASE_W, 485 / BASE_H),
    "deep_rage": (1360 / BASE_W, 565 / BASE_H),
    "freeze_pts": [
        (1060 / BASE_W, 435 / BASE_H),
        (1190 / BASE_W, 490 / BASE_H),
        (1310 / BASE_W, 540 / BASE_H),
        (1240 / BASE_W, 515 / BASE_H),
        (1390 / BASE_W, 580 / BASE_H),
    ],
}

COORDS_RATIO = {
    # 1. 首頁左下角「戰鬥」按鈕
    "attack_btn": (259 / BASE_W, 1080 / BASE_H),

    # 2. 進攻選單「尋找對戰目標」按鈕 (一般戰鬥 vs 排位戰)
    "normal_find_btn": (450 / BASE_W, 865 / BASE_H),
    "ranked_find_btn": (1057 / BASE_W, 865 / BASE_H),

    # 2.5 「我的軍隊」確認視窗右下角綠色「攻擊！」按鈕
    "attack_confirm_btn": (2172 / BASE_W, 1102 / BASE_H),

    # 3. 11 格卡牌正中央座標
    "cards": [(x / BASE_W, CARD_TAP_Y / BASE_H) for x in CARD_XS],

    # 4. 結算畫面正下方綠色「回營」按鈕 (預設中心)
    "return_home_btn": (1320 / BASE_W, 1026 / BASE_H),

    # 5. 每日勝利之星獎勵彈窗「確定」按鈕 (實測綠框 x=1166..1478, y=888..1004)
    "star_bonus_ok_btn": (1320 / BASE_W, 946 / BASE_H),
}


def run_adb(args: list, serial: Optional[str] = None, timeout: float = 15.0) -> str:
    cmd = ["adb"]
    if serial:
        cmd.extend(["-s", serial])
    cmd.extend(args)
    try:
        res = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
        )
        return res.stdout.strip()
    except subprocess.TimeoutExpired:
        print(f"    -> [警告] ADB 指令逾時 ({timeout}s): {' '.join(args[:3])}")
        return ""


def capture_screen_pil(serial: Optional[str] = None) -> Optional["Image.Image"]:
    """透過未壓縮 `adb exec-out screencap` 零拷貝快速轉為 PIL Image (~0.9s)。"""
    if not HAS_PIL:
        return None
    cmd = ["adb"]
    if serial:
        cmd.extend(["-s", serial])

    try:
        res = subprocess.run(
            cmd + ["exec-out", "screencap"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=4,
        )
        raw = res.stdout
        if res.returncode == 0 and len(raw) > 16:
            w, h, _ = struct.unpack("<III", raw[:12])
            expected_pixels = w * h * 4
            if 0 < w <= 4096 and 0 < h <= 4096 and len(raw) >= expected_pixels + 12:
                hdr = len(raw) - expected_pixels
                return Image.frombuffer("RGBA", (w, h), raw[hdr:], "raw", "RGBA", 0, 1)
    except Exception:
        pass

    try:
        res = subprocess.run(
            cmd + ["exec-out", "screencap", "-p"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
        )
        if res.returncode == 0 and res.stdout:
            return Image.open(io.BytesIO(res.stdout)).convert("RGB")
    except Exception:
        pass
    return None


def get_screen_landscape_size(serial: Optional[str] = None) -> Tuple[int, int]:
    out = run_adb(["shell", "wm", "size"], serial)
    m = re.search(r"(\d+)x(\d+)", out)
    if not m:
        return BASE_W, BASE_H
    d1, d2 = int(m.group(1)), int(m.group(2))
    return max(d1, d2), min(d1, d2)


def _px(img: "Image.Image", base_x: float, base_y: float) -> Tuple[int, int, int]:
    w, h = img.size
    x = min(w - 1, max(0, int((base_x / BASE_W) * w)))
    y = min(h - 1, max(0, int((base_y / BASE_H) * h)))
    p = img.getpixel((x, y))
    return p[0], p[1], p[2]


# =====================================================================
# 畫面狀態與卡牌狀態偵測
# =====================================================================

def is_home_screen_visible(img: Optional["Image.Image"]) -> bool:
    """檢查是否在家鄉村莊主畫面 (左下角亮黃色『戰鬥』按鈕未受彈窗遮暗)"""
    if img is None:
        return False
    r1, g1, b1 = _px(img, 259, 1000)
    r2, g2, b2 = _px(img, 180, 1150)
    return (r1 > 220 and g1 > 175 and b1 < 50) and (r2 > 220 and g2 > 165 and b2 < 50)


def is_attack_menu_visible(img: Optional["Image.Image"]) -> bool:
    """檢查是否已開啟左側『多人遊戲』(一般戰鬥 / 排位戰) 進攻選單。
    僅檢查左側『一般戰鬥』黃色按鈕 + 左下綠色『編輯軍隊』按鈕，避免『排位戰』
    在錦標賽報名期變藍色或次數用完變灰色時誤判。
    """
    if img is None:
        return False
    upper_pts = ((250, 830), (650, 830))
    lower_pts = ((250, 905), (650, 905))
    upper_ok = all(r > 235 and g > 190 and b < 100 for r, g, b in (_px(img, x, y) for x, y in upper_pts))
    lower_ok = all(r > 225 and 140 < g < 205 and b < 70 for r, g, b in (_px(img, x, y) for x, y in lower_pts))
    if not (upper_ok and lower_ok):
        return False
    r1, g1, b1 = _px(img, 350, 1125)
    r2, g2, b2 = _px(img, 390, 1165)
    return (g1 > 195 and g1 > b1 + 60) and (g2 > 180 and g2 > b2 + 80)


def is_army_confirm_visible(img: Optional["Image.Image"]) -> bool:
    """檢查是否停在『我的軍隊』確認視窗 (右下角綠色『攻擊！』按鈕 + 右上紅 X + 木質面板)"""
    if img is None:
        return False
    green_ok = all(
        g > 200 and r > 120 and g > b + 75
        for r, g, b in (_px(img, x, y) for x, y in ((2060, 1080), (2300, 1080), (2170, 1070)))
    )
    if not green_ok:
        return False
    xr, xg, xb = _px(img, 2335, 95)
    wr, wg, wb = _px(img, 1900, 350)
    return (xr > 220 and xr - xg > 100 and xr - xb > 100) and (60 < wr < 140 and wr > wg > wb)


def is_battle_screen_visible(img: Optional["Image.Image"]) -> bool:
    """檢查是否在偵查或戰鬥畫面 (左下角紅色『放棄 / 結束戰鬥』按鈕上下純紅邊緣，避開白色文字)"""
    if img is None:
        return False
    red_pts = ((170, 885), (270, 880), (370, 885), (170, 930), (270, 935), (370, 930))
    return all(r > 190 and g < 120 and b < 120 for r, g, b in (_px(img, x, y) for x, y in red_pts))


def detect_return_home_btn(img: Optional["Image.Image"]) -> Optional[Tuple[float, float]]:
    """
    檢查結算畫面正下方綠色『回營』按鈕是否出現。
    若出現則回傳按鈕比例座標；未出現回傳 None。
    """
    if img is None or is_battle_screen_visible(img) or is_home_screen_visible(img):
        return None
    for by in (1026, 1048, 1065, 1005):
        wings = ((1215, by), (1235, by), (1405, by), (1425, by))
        is_green = all(
            g > 175 and r > 90 and b < 100 and g > b + 80
            for r, g, b in (_px(img, x, y) for x, y in wings)
        )
        if is_green:
            br, bg, bb = _px(img, 1320, min(1190, by + 124))
            if br < 35 and bg < 35 and bb < 35:
                return (1320 / BASE_W, by / BASE_H)
    return None


def is_return_home_visible(img: Optional["Image.Image"]) -> bool:
    return detect_return_home_btn(img) is not None


def is_star_bonus_ok_visible(img: Optional["Image.Image"]) -> bool:
    """檢查每日勝利之星獎勵彈窗綠色『確定』按鈕 (避開中央文字，檢查左右綠翼與下緣)"""
    if img is None or is_battle_screen_visible(img) or is_home_screen_visible(img) or is_return_home_visible(img):
        return False
    green_pts = ((1200, 945), (1230, 945), (1410, 945), (1440, 945), (1320, 985))
    return all(
        g > 175 and r > 90 and b < 100 and g > b + 80
        for r, g, b in (_px(img, x, y) for x, y in green_pts)
    )


def _score_elixir_or_gold_region(img: "Image.Image", x0: int, y0: int, x1: int, y1: int) -> Tuple[int, int]:
    """統計指定區域內的『聖水 (洋紅紫)』與『金幣 (金黃)』像素數量。"""
    elixir_cnt = 0
    gold_cnt = 0
    for by in range(max(0, y0), min(BASE_H, y1), 10):
        for bx in range(max(0, x0), min(BASE_W, x1), 10):
            r, g, b = _px(img, bx, by)
            # 聖水：高紅高藍、低綠
            if r > 185 and b > 185 and g < 120 and (r - g) > 75 and (b - g) > 75:
                elixir_cnt += 1
            # 金幣：高紅中高綠、低藍
            elif r > 215 and 160 < g < 235 and b < 80 and (r - b) > 135:
                gold_cnt += 1
    return elixir_cnt, gold_cnt


def _find_green_button_clusters(img: "Image.Image") -> List[Tuple[int, int, int]]:
    """掃描畫面中下方 (x: 420..2220, y: 620..1040) 的綠色確認/選擇按鈕群聚，回傳 [(cx, cy, area), ...]。"""
    hits = []
    for by in range(620, 1040, 16):
        for bx in range(420, 2220, 16):
            r, g, b = _px(img, bx, by)
            if g > 175 and r > 80 and b < 105 and g > b + 75:
                hits.append((bx, by))
    if not hits:
        return []
    # 依 X 座標分群 (按鈕間距通常 > 120px)
    hits.sort(key=lambda p: p[0])
    clusters: List[List[Tuple[int, int]]] = []
    for pt in hits:
        if not clusters or pt[0] - clusters[-1][-1][0] > 90:
            clusters.append([pt])
        else:
            clusters[-1].append(pt)
    result = []
    for cl in clusters:
        if len(cl) >= 12:
            cx = sum(p[0] for p in cl) // len(cl)
            cy = sum(p[1] for p in cl) // len(cl)
            result.append((cx, cy, len(cl)))
    return result


def handle_reward_selection_popup(
    img: Optional["Image.Image"],
    screen_wh: Tuple[int, int],
    serial: Optional[str],
) -> bool:
    """
    偵測『選獎勵』彈窗，自動優先選擇『聖水』或『金幣』並點擊確認/領取。
    支援兩種版型：
      A) 每個獎勵卡下方各有獨立綠色按鈕 (2~4 顆並排綠鈕) -> 直接點聖水/金幣對應的那顆綠鈕
      B) 上方有多個獎勵卡、下方共用一顆置中綠色確認鈕 -> 先點聖水/金幣卡片，再點下方綠鈕
    回傳 True 表示已偵測並處理。
    """
    if (
        img is None
        or is_home_screen_visible(img)
        or is_attack_menu_visible(img)
        or is_army_confirm_visible(img)
        or is_battle_screen_visible(img)
        or is_return_home_visible(img)
    ):
        return False

    buttons = _find_green_button_clusters(img)
    if not buttons:
        return False

    # 版型 A：多顆並排綠色選擇/領取按鈕
    if len(buttons) >= 2:
        best_btn = None
        best_score = 0
        best_kind = ""
        for cx, cy, _ in buttons:
            e_cnt, g_cnt = _score_elixir_or_gold_region(img, cx - 150, cy - 340, cx + 150, cy - 35)
            score = max(e_cnt, g_cnt)
            if score > best_score:
                best_score = score
                best_btn = (cx, cy)
                best_kind = "聖水" if e_cnt >= g_cnt else "金幣"
        if best_btn is not None and best_score >= 12:
            fast_tap(
                (best_btn[0] / BASE_W, best_btn[1] / BASE_H),
                screen_wh,
                serial=serial,
                label=f"選擇獎勵 ({best_kind})",
            )
            time.sleep(0.8)
            return True

    # 版型 B：下方單一置中綠色按鈕 + 上方左/中/右多張獎勵卡 (排除單純的星數獎勵確認視窗)
    if len(buttons) == 1:
        bx, by, _ = buttons[0]
        if 1050 <= bx <= 1590 and by >= 760:
            zones = [
                ("左卡", 540, 340, 1020, by - 70),
                ("中卡", 1080, 340, 1560, by - 70),
                ("右卡", 1620, 340, 2100, by - 70),
            ]
            scored = []
            for zname, x0, y0, x1, y1 in zones:
                e_cnt, g_cnt = _score_elixir_or_gold_region(img, x0, y0, x1, y1)
                score = max(e_cnt, g_cnt)
                if score >= 18:
                    kind = "聖水" if e_cnt >= g_cnt else "金幣"
                    scored.append((score, kind, (x0 + x1) // 2, (y0 + y1) // 2, zname))
            # 至少偵測到 2 張卡片有資源色塊，或單一非星數獎勵選擇卡才點擊卡片
            if len(scored) >= 2 or (len(scored) == 1 and not is_star_bonus_ok_visible(img)):
                scored.sort(key=lambda item: item[0], reverse=True)
                _, kind, tx, ty, zname = scored[0]
                fast_tap(
                    (tx / BASE_W, ty / BASE_H),
                    screen_wh,
                    serial=serial,
                    label=f"點選獎勵卡片 ({zname}: {kind})",
                )
                time.sleep(0.45)
                fast_tap(
                    (bx / BASE_W, by / BASE_H),
                    screen_wh,
                    serial=serial,
                    label=f"確認領取 ({kind})",
                )
                time.sleep(0.8)
                return True

    return False


def find_modal_close_x(img: Optional["Image.Image"]) -> Optional[Tuple[float, float]]:
    """偵測首頁彈窗右上角紅色 X 關閉鈕 (排除戰鬥、進攻選單與我的軍隊確認視窗)"""
    if img is None or is_battle_screen_visible(img) or is_attack_menu_visible(img) or is_army_confirm_visible(img):
        return None
    xs_hit, ys_hit = [], []
    for by in range(70, 270, 12):
        for bx in range(1850, 2320, 12):
            r, g, b = _px(img, bx, by)
            if r > 205 and g < 60 and b < 60:
                xs_hit.append(bx)
                ys_hit.append(by)
    if len(xs_hit) >= 4:
        return (sum(xs_hit) / len(xs_hit) / BASE_W, sum(ys_hit) / len(ys_hit) / BASE_H)
    return None


def _portrait_max_saturation(img: "Image.Image", cx: int) -> int:
    max_sat = 0
    for dx in (-25, 0, 25):
        for dy in (1060, 1085, 1110, 1135):
            r, g, b = _px(img, cx + dx, dy)
            sat = max(r, g, b) - min(r, g, b)
            if sat > max_sat:
                max_sat = sat
    return max_sat


def is_card_available(img: Optional["Image.Image"], slot_idx: int) -> bool:
    """
    檢查第 slot_idx (0..10) 格是否仍有可用兵力/法術或尚未開技能的英雄：
    實測用完 (x0) 或技能已用/陣亡之卡牌頭像會變成純灰階 (max_sat == 0)；可用卡牌為彩色 (max_sat >= 45)。
    """
    if img is None or not (0 <= slot_idx < len(CARD_XS)):
        return False
    return _portrait_max_saturation(img, CARD_XS[slot_idx]) >= 45


def is_hero_alive_ability_ready(img: Optional["Image.Image"], slot_idx: int) -> bool:
    """
    檢查家鄉英雄 (slot 4..7) 是否『已上場且存活且技能尚未開啟』：
    - 已上場存活：卡牌上方 y=975 有血條 (飽和高，實測 ~235；陣亡則為灰黑 max_sat==0)
    - 技能尚未使用：頭像區仍為彩色 (max_sat >= 45；已開技能則變純灰階 max_sat==0)
    """
    if img is None or slot_idx not in HERO_SLOTS:
        return False
    cx = CARD_XS[slot_idx]
    if _portrait_max_saturation(img, cx) < 45:
        return False
    hp_sat = 0
    for dx in (-35, -15, 15, 35):
        r, g, b = _px(img, cx + dx, 975)
        hp_sat = max(hp_sat, max(r, g, b) - min(r, g, b))
    return hp_sat >= 70


# =====================================================================
# 家鄉地圖西北側紅線偵測與平鋪下兵點生成
# =====================================================================

def _is_red_line_px(r: int, g: int, b: int) -> bool:
    return r > 145 and r - g > 65 and r - b > 75


def detect_nw_deploy_line(
    img: Optional["Image.Image"],
    count: int = 12,
    offset_px: int = 38,
) -> List[Tuple[float, float]]:
    """
    沿西北邊界由左往右掃描紅色禁止部署線，取外側 offset_px 生成 count 個均勻平鋪下兵點。
    若紅線未顯現或受特殊場景影響，退回實測校準之西北草地外圍線。
    """
    if img is not None:
        rgb = img.convert("RGB")
        pix = rgb.load()
        w, h = rgb.size
        sx, sy = w / BASE_W, h / BASE_H

        hits = []
        for bx in range(380, 1220, 24):
            # 沿對角線上方往下掃找第一個紅線像素
            y_start = max(110, int(520 - (bx - 380) * 0.48 - 140))
            y_end = min(640, y_start + 260)
            for by in range(y_start, y_end, 4):
                r, g, b = pix[int(bx * sx), int(by * sy)][:3]
                if _is_red_line_px(r, g, b):
                    # 往左上方外推 offset_px，避開左下角「放棄」鈕與戰利品欄
                    out_x = max(350, bx - int(offset_px * 0.7))
                    out_y = max(125, by - int(offset_px * 0.7))
                    if not (out_x < 430 and out_y < 330):
                        hits.append((out_x, out_y))
                    break

        if len(hits) >= 6:
            pts = []
            for i in range(count):
                idx = min(len(hits) - 1, int(i * (len(hits) - 1) / max(1, count - 1)))
                px_x, px_y = hits[idx]
                pts.append((px_x / BASE_W, px_y / BASE_H))
            return pts

    if count == len(NW_FALLBACK_LINE):
        return [(x / BASE_W, y / BASE_H) for x, y in NW_FALLBACK_LINE]

    pts = []
    for i in range(count):
        t = i / max(1, count - 1)
        x = 415 + t * (1125 - 415)
        y = 505 + t * (160 - 505)
        pts.append((x / BASE_W, y / BASE_H))
    return pts


# =====================================================================
# 點擊與軍隊部署輔助
# =====================================================================

def make_tap_cmd(
    ratio_xy: Tuple[float, float],
    screen_wh: Tuple[int, int],
    jitter_px: int = 5,
) -> str:
    w, h = screen_wh
    cx = int(ratio_xy[0] * w) + random.randint(-jitter_px, jitter_px)
    cy = int(ratio_xy[1] * h) + random.randint(-jitter_px, jitter_px)
    return f"input tap {cx} {cy}"


def fast_tap(
    ratio_xy: Tuple[float, float],
    screen_wh: Tuple[int, int],
    jitter_px: int = 5,
    serial: Optional[str] = None,
    label: str = "",
):
    cmd_str = make_tap_cmd(ratio_xy, screen_wh, jitter_px)
    if label:
        print(f"    -> [Tap] {label}: {cmd_str}")
    run_adb(["shell", cmd_str], serial)


def deploy_slot_points(
    slot_idx: int,
    points: List[Tuple[float, float]],
    screen_wh: Tuple[int, int],
    serial: Optional[str],
    delay_sec: float = 0.06,
    label: str = "",
):
    if not points:
        return
    cmds = [make_tap_cmd(COORDS_RATIO["cards"][slot_idx], screen_wh, jitter_px=5)]
    for pt in points:
        cmds.append(f"sleep {delay_sec:.2f}")
        cmds.append(make_tap_cmd(pt, screen_wh, jitter_px=8))
    if label:
        print(f"    -> [下兵] {label} ({len(points)} 點)")
    run_adb(["shell", "; ".join(cmds)], serial)


def deploy_opening_wave(
    deploy_line: List[Tuple[float, float]],
    screen_wh: Tuple[int, int],
    serial: Optional[str],
    img: Optional["Image.Image"],
):
    """
    依序執行開戰第一波：
      1) 蠻王與女王分別下在進攻線兩端清邊 (女王於角落方便巨箭貫穿陣型)
      2) 飛龍 (x14) 一字平鋪整條西北線
      3) 氣球兵 (x8) 緊跟飛龍平鋪探黑雷並加速拆外圈防禦
      4) 攻城機器、大守護者 (空中光環) 與亡靈王子從主力後方中央跟進
    """
    n = len(deploy_line)
    left_pt = deploy_line[max(0, n // 5)]
    corner_pt = deploy_line[0]
    mid_pt = deploy_line[n // 2]
    prince_pt = deploy_line[min(n - 1, n // 2 + 1)]
    balloon_pts = [deploy_line[min(n - 1, int(i * (n - 1) / 7))] for i in range(8)]

    # 1. 雙王清邊
    if img is None or is_card_available(img, SLOT_KING):
        deploy_slot_points(SLOT_KING, [left_pt], screen_wh, serial, label="野蠻人之王 (左翼清邊)")
    if img is None or is_card_available(img, SLOT_QUEEN):
        deploy_slot_points(SLOT_QUEEN, [corner_pt], screen_wh, serial, label="弓箭女皇 (角落巨箭位)")

    # 2. 飛龍與氣球主力一字平鋪
    if img is None or is_card_available(img, SLOT_DRAGON):
        deploy_slot_points(SLOT_DRAGON, deploy_line, screen_wh, serial, delay_sec=0.06, label="飛龍主力平鋪")
    if img is None or is_card_available(img, SLOT_BALLOON):
        deploy_slot_points(SLOT_BALLOON, balloon_pts, screen_wh, serial, delay_sec=0.06, label="氣球兵跟進探雷")

    # 3. 攻城機器、大守護者 (空中光環) 與亡靈王子跟進主力後方
    if img is None or is_card_available(img, SLOT_SIEGE):
        deploy_slot_points(SLOT_SIEGE, [mid_pt], screen_wh, serial, label="攻城機器 (中路推本)")
    if img is None or is_card_available(img, SLOT_WARDEN):
        deploy_slot_points(SLOT_WARDEN, [mid_pt], screen_wh, serial, label="大守護者 (空中光環)")
    if img is None or is_card_available(img, SLOT_PRINCE):
        deploy_slot_points(SLOT_PRINCE, [prince_pt], screen_wh, serial, label="亡靈王子 (空中協同)")


def sweep_remaining_troops(
    img: Optional["Image.Image"],
    deploy_line: List[Tuple[float, float]],
    screen_wh: Tuple[int, int],
    serial: Optional[str],
):
    """補放尚有剩餘數量 (頭像仍為彩色) 的飛龍、氣球、攻城機器或未上場英雄"""
    if img is None or not is_battle_screen_visible(img):
        return
    n = len(deploy_line)
    mid_pt = deploy_line[n // 2]

    if is_card_available(img, SLOT_DRAGON):
        deploy_slot_points(SLOT_DRAGON, deploy_line[::2], screen_wh, serial, delay_sec=0.06, label="補放剩餘飛龍")
    if is_card_available(img, SLOT_BALLOON):
        deploy_slot_points(SLOT_BALLOON, deploy_line[1::2], screen_wh, serial, delay_sec=0.06, label="補放剩餘氣球")
    if is_card_available(img, SLOT_SIEGE):
        deploy_slot_points(SLOT_SIEGE, [mid_pt], screen_wh, serial, label="補放攻城機器")
    for slot_idx, name in ((SLOT_KING, "蠻王"), (SLOT_QUEEN, "女王"), (SLOT_WARDEN, "大守護者"), (SLOT_PRINCE, "亡靈王子")):
        # 若有彩色頭像但尚未有血條，代表還沒下場
        cx = CARD_XS[slot_idx]
        hp_sat = max(
            max(_px(img, cx + dx, 975)) - min(_px(img, cx + dx, 975))
            for dx in (-35, -15, 15, 35)
        )
        if is_card_available(img, slot_idx) and hp_sat < 70:
            deploy_slot_points(slot_idx, [mid_pt], screen_wh, serial, label=f"補放 {name}")


def trigger_hero_abilities(
    img: Optional["Image.Image"],
    screen_wh: Tuple[int, int],
    serial: Optional[str],
    slots: Tuple[int, ...] = HERO_SLOTS,
):
    """只點擊『已上場存活且技能尚未施放』的英雄卡牌"""
    if img is not None and not is_battle_screen_visible(img):
        return
    names = {SLOT_KING: "蠻王", SLOT_QUEEN: "女王", SLOT_WARDEN: "大守護者", SLOT_PRINCE: "亡靈王子"}
    cmds = []
    triggered = []
    for slot_idx in slots:
        if img is None or is_hero_alive_ability_ready(img, slot_idx):
            if cmds:
                cmds.append("sleep 0.05")
            cmds.append(make_tap_cmd(COORDS_RATIO["cards"][slot_idx], screen_wh, jitter_px=5))
            triggered.append(names[slot_idx])
    if cmds:
        print(f"    -> [英雄技能] 開啟 {', '.join(triggered)}")
        run_adb(["shell", "; ".join(cmds)], serial)


# =====================================================================
# 主戰鬥迴圈
# =====================================================================

def run_multiplayer_loop(
    rounds: int,
    mode: str = "normal",
    max_battle_sec: int = 210,
    serial: Optional[str] = None,
):
    print("===================================================================")
    print("  CoC 家鄉多人遊戲自動打星/刷資源腳本 (飛龍氣球戰車四王流)")
    print("===================================================================")
    print("  -> 等待 ADB 裝置連線...", flush=True)
    wait_cmd = ["adb"] + (["-s", serial] if serial else []) + ["wait-for-device"]
    try:
        subprocess.run(wait_cmd, timeout=10)
    except subprocess.TimeoutExpired:
        print("\n[!] 等待 ADB 裝置逾時 (10 秒)！目前 `adb devices` 狀態：")
        print(run_adb(["devices"]) or "(無輸出)")
        sys.exit(1)

    screen_wh = get_screen_landscape_size(serial)
    find_btn_key = "ranked_find_btn" if mode == "ranked" else "normal_find_btn"
    mode_label = "排位戰" if mode == "ranked" else "一般戰鬥"

    print(f"  -> 螢幕橫向解析度 : {screen_wh[0]} x {screen_wh[1]}")
    print(f"  -> 對戰模式       : {mode_label}")
    print(f"  -> 智慧畫面偵測   : {'啟用 (Raw Screencap)' if HAS_PIL else '停用'}")
    print(f"  -> 預計執行場數   : {rounds} 場 (按 Ctrl+C 可隨時停止)")
    print("===================================================================")

    for r in range(1, rounds + 1):
        print(f"\n==================== [第 {r} / {rounds} 場多人對戰] ====================")

        # Step 1: 確認在家鄉主畫面、進攻選單或我的軍隊確認視窗，關閉任何擋路彈窗
        if HAS_PIL:
            t_ready = time.time()
            while time.time() - t_ready < 60.0:
                img = capture_screen_pil(serial)
                if (
                    is_home_screen_visible(img)
                    or is_attack_menu_visible(img)
                    or is_army_confirm_visible(img)
                    or is_battle_screen_visible(img)
                ):
                    break
                ret_xy = detect_return_home_btn(img)
                if ret_xy:
                    fast_tap(ret_xy, screen_wh, serial=serial, label="回營 (Return Home)")
                    time.sleep(1.5)
                    continue
                if handle_reward_selection_popup(img, screen_wh, serial):
                    continue
                if is_star_bonus_ok_visible(img):
                    fast_tap(COORDS_RATIO["star_bonus_ok_btn"], screen_wh, serial=serial, label="關閉星數獎勵彈窗")
                    time.sleep(1.0)
                    continue
                close_xy = find_modal_close_x(img)
                if close_xy:
                    fast_tap(close_xy, screen_wh, serial=serial, label="關閉彈窗 (X)")
                    time.sleep(0.8)
                    continue
                time.sleep(0.5)

        cur_img = capture_screen_pil(serial) if HAS_PIL else None
        if not is_battle_screen_visible(cur_img):
            if not is_attack_menu_visible(cur_img) and not is_army_confirm_visible(cur_img):
                print("[Step 1] 點擊左下角『戰鬥』...")
                fast_tap(COORDS_RATIO["attack_btn"], screen_wh, serial=serial, label="戰鬥 (Attack)")

                menu_opened = not HAS_PIL
                if HAS_PIL:
                    t_wait = time.time()
                    while time.time() - t_wait < 5.0:
                        time.sleep(0.25)
                        img = capture_screen_pil(serial)
                        if is_attack_menu_visible(img) or is_army_confirm_visible(img):
                            menu_opened = True
                            cur_img = img
                            break
                        if is_home_screen_visible(img) and time.time() - t_wait >= 1.1:
                            fast_tap(COORDS_RATIO["attack_btn"], screen_wh, serial=serial, label="重試點擊戰鬥")
                else:
                    time.sleep(1.0)

                if not menu_opened:
                    print("  -> [防誤觸] 未偵測到『進攻選單』，取消本輪以免誤觸首頁。")
                    continue

            # Step 2: 若在進攻選單，先點「尋找對戰目標」進入「我的軍隊」確認視窗
            if not is_army_confirm_visible(cur_img):
                print(f"[Step 2] 點擊『{mode_label} - 尋找對戰目標』...")
                fast_tap(COORDS_RATIO[find_btn_key], screen_wh, serial=serial, label="尋找對戰目標")

                if HAS_PIL:
                    t_confirm = time.time()
                    while time.time() - t_confirm < 6.0:
                        time.sleep(0.25)
                        img = capture_screen_pil(serial)
                        if is_army_confirm_visible(img) or is_battle_screen_visible(img):
                            cur_img = img
                            break
                        if is_attack_menu_visible(img) and time.time() - t_confirm >= 1.2:
                            fast_tap(COORDS_RATIO[find_btn_key], screen_wh, serial=serial, label="重試尋找對戰目標")
                else:
                    time.sleep(1.2)

            # Step 2.5: 在「我的軍隊」確認視窗點擊右下角綠色「攻擊！」正式開始配對
            if not is_battle_screen_visible(cur_img):
                if HAS_PIL and not is_army_confirm_visible(cur_img):
                    print("  -> [防誤觸] 未進入『我的軍隊』確認視窗，取消本輪以免誤觸首頁。")
                    continue
                print("[Step 2.5] 點擊『我的軍隊 -> 攻擊！』開始配對...")
                fast_tap(COORDS_RATIO["attack_confirm_btn"], screen_wh, serial=serial, label="攻擊！(Attack!)")

        # Step 3: 等待進入敵方村莊偵查/戰鬥畫面
        print("[Step 3] 配對對手中，等待地圖載入...")
        battle_img = None
        battle_entered = not HAS_PIL
        if HAS_PIL:
            time.sleep(1.5)
            t_load = time.time()
            while time.time() - t_load < 25.0:
                img = capture_screen_pil(serial)
                if is_army_confirm_visible(img):
                    fast_tap(COORDS_RATIO["attack_confirm_btn"], screen_wh, serial=serial, label="重試點擊攻擊！")
                    time.sleep(1.2)
                    continue
                if is_attack_menu_visible(img):
                    fast_tap(COORDS_RATIO[find_btn_key], screen_wh, serial=serial, label="重試尋找對戰目標")
                    time.sleep(1.2)
                    continue
                if is_battle_screen_visible(img):
                    battle_img = img
                    battle_entered = True
                    print("  -> [智慧偵測] 已進入對手村莊，開始偵測紅線並部署軍隊！")
                    break
                time.sleep(0.25)
        else:
            time.sleep(7.0)

        if not battle_entered:
            print("  -> [防誤觸] 未進入戰場畫面，取消本輪下兵以免誤觸首頁。")
            continue

        # 先點一下飛龍卡牌觸發地圖紅線顯示，快速截圖偵測西北側下兵線
        if HAS_PIL:
            fast_tap(COORDS_RATIO["cards"][SLOT_DRAGON], screen_wh, serial=serial)
            time.sleep(0.2)
            redline_img = capture_screen_pil(serial) or battle_img
        else:
            redline_img = None

        deploy_line = detect_nw_deploy_line(redline_img, count=14, offset_px=38)
        print(
            "  -> [下兵路線] 西北平鋪線: "
            f"({int(deploy_line[0][0] * BASE_W)},{int(deploy_line[0][1] * BASE_H)}) -> "
            f"({int(deploy_line[-1][0] * BASE_W)},{int(deploy_line[-1][1] * BASE_H)})"
        )

        # 第一波依陣容完整部署：雙王清邊 -> 飛龍/氣球一字平鋪 -> 攻城/永王/亡靈王子跟進
        deploy_opening_wave(deploy_line, screen_wh, serial, redline_img)
        battle_start_ts = time.time()

        # 補檢查一次是否仍有未下完的飛龍/氣球/英雄
        if HAS_PIL:
            time.sleep(0.5)
            check_img = capture_screen_pil(serial)
            sweep_remaining_troops(check_img, deploy_line, screen_wh, serial)

        # Step 4: 依戰鬥時間節奏施放法術、女王巨箭、永王無敵與四王技能，並監控結算「回營」
        print("[Step 4] 監控戰鬥進度中 (女王巨箭、永王無敵+治療、3狂暴/5冰凍法術)...")
        queen_arrow_done = False
        rage1_done = False
        warden_tome_done = False
        rage2_done = False
        rage3_done = False
        hero_burst_done = False
        freeze_count = 0
        last_freeze_ts = 0.0
        last_ability_ts = battle_start_ts
        sweep_retries = 0
        battle_ended_cleanly = False

        freeze_targets = CORE_SPELL_PTS["freeze_pts"]

        while time.time() - battle_start_ts < max_battle_sec:
            time.sleep(0.4)
            img = capture_screen_pil(serial)

            # A. 檢查戰鬥是否已結束 (出現「回營」或已回到家鄉/彈窗)
            if is_return_home_visible(img):
                time.sleep(0.25)
                confirm_img = capture_screen_pil(serial)
                if is_return_home_visible(confirm_img):
                    print("  -> [智慧偵測] 戰鬥結束！偵測到『回營』按鈕！")
                    battle_ended_cleanly = True
                    break
            if is_home_screen_visible(img) or is_star_bonus_ok_visible(img) or find_modal_close_x(img) is not None:
                print("  -> [智慧偵測] 偵測到已返回村莊或結算彈窗，結束本場監控！")
                battle_ended_cleanly = True
                break

            elapsed = time.time() - battle_start_ts

            # 若前 5 秒內仍有零星兵力沒放下去，最多補放 2 次
            if HAS_PIL and sweep_retries < 2 and 1.8 <= elapsed <= 6.0:
                sweep_retries += 1
                sweep_remaining_troops(img, deploy_line, screen_wh, serial)

            # B. 2.2s：女王在角落方向對準陣型 -> 立即開啟巨箭貫穿防空/吹風機
            if not queen_arrow_done and elapsed >= 2.2:
                queen_arrow_done = True
                trigger_hero_abilities(img, screen_wh, serial, slots=(SLOT_QUEEN,))

            # C. 4.0s：飛龍與氣球切入外環 -> 施放第一瓶狂暴法術
            if not rage1_done and elapsed >= 4.0:
                rage1_done = True
                if img is None or is_card_available(img, SLOT_RAGE):
                    deploy_slot_points(SLOT_RAGE, [CORE_SPELL_PTS["entry_rage"]], screen_wh, serial, label="狂暴法術 #1 (進場提速)")

            # D. 6.5s：部隊進入防空/投石/天鷹火力區 -> 開啟大守護者無敵+治療書卷！
            if not warden_tome_done and elapsed >= 6.5:
                warden_tome_done = True
                trigger_hero_abilities(img, screen_wh, serial, slots=(SLOT_WARDEN,))
                last_ability_ts = time.time()

            # E. 9.5s & 15.0s：施放第二、三瓶狂暴推進核心與後排
            if not rage2_done and elapsed >= 9.5:
                rage2_done = True
                if img is None or is_card_available(img, SLOT_RAGE):
                    deploy_slot_points(SLOT_RAGE, [CORE_SPELL_PTS["core_rage"]], screen_wh, serial, label="狂暴法術 #2 (核心爆發)")
            if not rage3_done and elapsed >= 15.0:
                rage3_done = True
                if img is None or is_card_available(img, SLOT_RAGE):
                    deploy_slot_points(SLOT_RAGE, [CORE_SPELL_PTS["deep_rage"]], screen_wh, serial, label="狂暴法術 #3 (後排收尾)")

            # F. 8.0s 起每 3.8 秒輪流施放 5 瓶冰凍法術持續凍結核心防禦
            if elapsed >= 8.0 and freeze_count < 5 and (time.time() - last_freeze_ts >= 3.8):
                if img is None or is_card_available(img, SLOT_FREEZE):
                    pt = freeze_targets[freeze_count % len(freeze_targets)]
                    freeze_count += 1
                    last_freeze_ts = time.time()
                    deploy_slot_points(SLOT_FREEZE, [pt], screen_wh, serial, label=f"冰凍法術 #{freeze_count} (凍結核心防禦)")
                else:
                    freeze_count = 5

            # G. 13.0s：開啟蠻王與亡靈王子技能
            if not hero_burst_done and elapsed >= 13.0:
                hero_burst_done = True
                trigger_hero_abilities(img, screen_wh, serial, slots=(SLOT_KING, SLOT_PRINCE))
                last_ability_ts = time.time()

            # H. 後續每 5 秒補檢查一次尚未開過技能且仍存活的英雄
            if elapsed >= 18.0 and time.time() - last_ability_ts >= 5.0:
                trigger_hero_abilities(img, screen_wh, serial, slots=HERO_SLOTS)
                last_ability_ts = time.time()

        # Step 5: 返回家鄉村莊並關閉獎勵彈窗
        if HAS_PIL:
            if not battle_ended_cleanly:
                print("[Step 5] 戰鬥監控逾時，持續等待『回營』或回到村莊畫面...")
                t_wait_end = time.time()
                while time.time() - t_wait_end < 90.0:
                    img = capture_screen_pil(serial)
                    if is_home_screen_visible(img) or is_return_home_visible(img):
                        break
                    time.sleep(0.5)

            img_after = capture_screen_pil(serial)
            ret_xy = detect_return_home_btn(img_after)
            if ret_xy:
                print("[Step 5] 點擊『回營 (Return Home)』返回家鄉村莊...")
                fast_tap(ret_xy, screen_wh, serial=serial, label="回營 (Return Home)")
                time.sleep(1.5)

            t_home = time.time()
            while time.time() - t_home < 15.0:
                img = capture_screen_pil(serial)
                if is_home_screen_visible(img):
                    break
                ret_xy = detect_return_home_btn(img)
                if ret_xy:
                    fast_tap(ret_xy, screen_wh, serial=serial)
                elif handle_reward_selection_popup(img, screen_wh, serial):
                    pass
                elif is_star_bonus_ok_visible(img):
                    fast_tap(COORDS_RATIO["star_bonus_ok_btn"], screen_wh, serial=serial, label="關閉星數獎勵彈窗")
                    time.sleep(0.8)
                else:
                    close_xy = find_modal_close_x(img)
                    if close_xy:
                        fast_tap(close_xy, screen_wh, serial=serial, label="關閉彈窗 (X)")
                        time.sleep(0.8)
                time.sleep(0.25)
        else:
            print("[Step 5] 點擊『回營 (Return Home)』返回家鄉村莊...")
            fast_tap(COORDS_RATIO["return_home_btn"], screen_wh, serial=serial, label="回營 (Return Home)")
            time.sleep(4.0)

    print("\n===================================================================")
    print(f"  已完成全部 {rounds} 場家鄉多人遊戲自動對戰！")
    print("===================================================================")


def main():
    parser = argparse.ArgumentParser(description="CoC 家鄉多人遊戲自動打星腳本 (飛龍氣球戰車四王流)")
    parser.add_argument("-n", "--rounds", type=int, default=15, help="要連續執行的對戰場數 (預設: 15)")
    parser.add_argument("-m", "--mode", choices=["normal", "ranked"], default="normal", help="對戰模式: normal=一般戰鬥 / ranked=排位戰 (預設: normal)")
    parser.add_argument("-s", "--serial", type=str, default=None, help="指定 ADB 裝置序號")
    parser.add_argument("--max-sec", type=int, default=210, help="單場最長等待秒數 (預設: 210 秒)")
    args = parser.parse_args()

    try:
        run_multiplayer_loop(
            rounds=args.rounds,
            mode=args.mode,
            max_battle_sec=args.max_sec,
            serial=args.serial,
        )
    except KeyboardInterrupt:
        print("\n[!] 已收到 Ctrl+C，腳本安全停止。")
        sys.exit(0)


if __name__ == "__main__":
    main()
