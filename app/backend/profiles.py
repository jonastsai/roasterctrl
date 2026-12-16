from __future__ import annotations

from typing import Any, Dict, List


def _build_curve(
    knots: List[tuple[int, float]],
    stages: List[Dict[str, Any]],
    step: int = 5,
) -> List[Dict[str, Any]]:
    """Interpolate smooth BT + RoR + Heat/Vent target points from (time_sec, bt_c) knots."""
    # Catmull-Rom / cubic Hermite style monotone interpolation using PCHIP-like tangents
    xs = [k[0] for k in knots]
    ys = [k[1] for k in knots]
    n = len(xs)

    # Compute slopes at knots
    m = [0.0] * n
    for i in range(n):
        if i == 0:
            m[i] = (ys[1] - ys[0]) / max(1, xs[1] - xs[0])
        elif i == n - 1:
            m[i] = (ys[-1] - ys[-2]) / max(1, xs[-1] - xs[-2])
        else:
            d0 = (ys[i] - ys[i - 1]) / max(1, xs[i] - xs[i - 1])
            d1 = (ys[i + 1] - ys[i]) / max(1, xs[i + 1] - xs[i])
            if d0 * d1 <= 0:
                m[i] = 0.0
            else:
                m[i] = 0.5 * (d0 + d1)

    def eval_bt(t: float) -> float:
        if t <= xs[0]:
            return ys[0]
        if t >= xs[-1]:
            return ys[-1]
        for i in range(n - 1):
            if xs[i] <= t <= xs[i + 1]:
                h = xs[i + 1] - xs[i]
                s = (t - xs[i]) / h
                s2 = s * s
                s3 = s2 * s
                h00 = 2 * s3 - 3 * s2 + 1
                h10 = s3 - 2 * s2 + s
                h01 = -2 * s3 + 3 * s2
                h11 = s3 - s2
                return h00 * ys[i] + h10 * h * m[i] + h01 * ys[i + 1] + h11 * h * m[i + 1]
        return ys[-1]

    def stage_hv(t: int) -> tuple[int, int]:
        h_val, v_val = 70, 30
        for st in stages:
            if st["start_sec"] <= t <= st["end_sec"]:
                return int(st["heat"]), int(st["vent"])
            if t > st["end_sec"]:
                h_val, v_val = int(st["heat"]), int(st["vent"])
        return h_val, v_val

    points: List[Dict[str, Any]] = []
    t_end = xs[-1]
    for t in range(0, t_end + 1, step):
        bt = eval_bt(t)
        # RoR in °C/min using centered finite diff over 10s
        if t < 65:
            ror = 0.0
        else:
            t_prev = max(0, t - 10)
            t_next = min(t_end, t + 10)
            ror = (eval_bt(t_next) - eval_bt(t_prev)) / max(1, (t_next - t_prev)) * 60.0
            ror = max(0.0, min(25.0, ror))
        heat, vent = stage_hv(t)
        points.append({
            "t": t,
            "bt": round(bt, 1),
            "ror": round(ror, 1),
            "heat": heat,
            "vent": vent,
        })
    return points


RAW_PROFILES: List[Dict[str, Any]] = [
    {
        "id": "kenya-aa-shb-medium",
        "name": "肯亞 AA / SL28 高山極硬豆 — 經典中焙",
        "subtitle": "黑醋栗・烏梅酸甜・黑糖可可尾韻",
        "featured": True,
        "origin": "肯亞 (Kenya)",
        "region_group": "非洲",
        "bean_type": "肯亞 AA / AB (SL28, SL34)",
        "process": "雙重水洗 (Washed)",
        "density": "極硬豆 SHB (1,700–2,000m)",
        "roast_level": "medium",
        "roast_level_label": "中焙",
        "tags": ["肯亞", "極硬豆 SHB", "水洗", "中焙", "推薦"],
        "batch_size_g": 350,
        "charge_temp": 200,
        "tp_target": {"t": 80, "bt": 96},
        "dry_end_target": {"t": 255, "bt": 150},
        "fc_start_target": {"t": 480, "bt": 197},
        "drop_temp": 215,
        "total_time_sec": 600,
        "dtr_target": "18% – 21% (約 1:50 – 2:05)",
        "flavor_notes": [
            "黑醋栗、熟烏梅果香",
            "圓潤酸甜不咬口（柔和磷酸感）",
            "黑糖、可可與焦糖甜感",
            "飽滿厚實的 Body 與乾淨尾韻",
        ],
        "roasting_logic": (
            "肯亞高山極硬豆細胞結構緻密、含水率緊實，最忌諱「前半段給熱不足導致夾生」或「一爆前急收火造成 RoR 斷崖失速」。\n"
            "1. **高溫入豆＋短暫悶蒸（Soak）**：200°C 入豆，前 35 秒以中低火力讓豆表吸收鍋內餘熱不燙傷，接著迅速拉高至 85% 火力、維持低排風（25%）蓄熱穿透豆芯。\n"
            "2. **平穩梅納期**：轉黃（150°C）後採階梯式緩降火力（85% → 70% → 58%），同步漸開排風（35% → 45%），讓 RoR 平順遞減，充分堆疊焦糖與莓果甜香。\n"
            "3. **一爆前預降火＋拉大排風**：約 190°C（一爆前）提前降至 45% 火力、排風開至 60% 排煙排銀皮；進入一爆（197°C）後微火 38% 穩住發展期 1分50秒～2分鐘（DTR 19~20%），於 215°C（一爆結束後、二爆前）下豆，將尖銳果酸轉化為厚實酸甜！"
        ),
        "skywalker_tips": [
            "黑武士滾筒壁較薄，脫水期排風切勿超過 30%，否則熱量易被抽空、拖長脫水期。",
            "一爆聲音是最佳判斷基準：不同機台探針可能有些許溫差，聽到清脆密集一爆聲即按下「一爆開始 (FCs)」並開始計算發展率。",
            "若這批烘起來覺得酸味仍偏尖銳，下次可將一爆後發展時間多拉長 10–15 秒或提高下豆溫 1–2°C。",
        ],
        "stages": [
            {"name": "悶蒸回溫", "start_sec": 0, "end_sec": 35, "heat": 40, "vent": 20, "note": "入豆後短暫悶蒸，讓極硬豆均勻吸熱不焦表"},
            {"name": "強力脫水", "start_sec": 36, "end_sec": 240, "heat": 85, "vent": 25, "note": "全力蓄熱穿透豆芯，維持低排風鎖住熱能至轉黃 150°C"},
            {"name": "梅納前段", "start_sec": 241, "end_sec": 360, "heat": 70, "vent": 35, "note": "小幅降火、漸開排風，保持 RoR 穩定平滑下降"},
            {"name": "梅納後段", "start_sec": 361, "end_sec": 455, "heat": 58, "vent": 45, "note": "準備迎接一爆，持續排氣避免煙味附著"},
            {"name": "一爆轉折", "start_sec": 456, "end_sec": 520, "heat": 45, "vent": 60, "note": "提前降火抑制放熱暴衝，拉大排風清除銀皮與煙霧"},
            {"name": "中焙發展", "start_sec": 521, "end_sec": 600, "heat": 38, "vent": 70, "note": "微火穩定發展至 DTR ~20%、215°C 下豆並立即開啟冷卻"},
        ],
        "knots": [
            (0, 200.0), (45, 112.0), (80, 96.0), (120, 106.0),
            (180, 127.0), (255, 150.0), (330, 170.0), (405, 185.5),
            (480, 197.0), (540, 207.0), (600, 215.0),
        ],
    },
    {
        "id": "kenya-ab-shb-light-medium",
        "name": "肯亞 AA/AB 高山極硬豆 — 中淺焙",
        "subtitle": "鮮明洛神・紅醋栗果汁感・明亮花果酸",
        "featured": False,
        "origin": "肯亞 (Kenya)",
        "region_group": "非洲",
        "bean_type": "肯亞 AA / AB (SL28, Ruiru 11)",
        "process": "雙重水洗 (Washed)",
        "density": "極硬豆 SHB (1,750–2,000m)",
        "roast_level": "light_medium",
        "roast_level_label": "中淺焙",
        "tags": ["肯亞", "極硬豆 SHB", "水洗", "中淺焙"],
        "batch_size_g": 350,
        "charge_temp": 202,
        "tp_target": {"t": 75, "bt": 98},
        "dry_end_target": {"t": 240, "bt": 150},
        "fc_start_target": {"t": 450, "bt": 196},
        "drop_temp": 208,
        "total_time_sec": 535,
        "dtr_target": "14% – 16% (約 1:20 – 1:30)",
        "flavor_notes": [
            "鮮明洛神花、紅醋栗與葡萄柚酸質",
            "清透多汁（Juicy）口感",
            "尾韻帶淡淡蔗糖甜香",
        ],
        "roasting_logic": (
            "相較於中焙版本，中淺焙節奏更緊湊：以略高入豆溫與更充沛的前段熱能縮短脫水至 4 分鐘左右，確保豆芯熟透但不拉長焦糖化。\n"
            "一爆後發展控制在 1分25秒（DTR ~15.5%），於 208°C 左右下豆，最大限度保留肯亞最具代表性的明亮漿果與番茄／洛神酸香。"
        ),
        "skywalker_tips": [
            "前段需保持足夠火力讓 4:00 左右轉黃，避免脫水過慢讓果酸變得呆板。",
            "下豆溫偏低時更要注意「熟透度」：若喝起來有青草生澀感，代表前段熱能不足或發展低於 14%。",
        ],
        "stages": [
            {"name": "短暫悶蒸", "start_sec": 0, "end_sec": 30, "heat": 45, "vent": 20, "note": "快速回穩鍋溫"},
            {"name": "高能脫水", "start_sec": 31, "end_sec": 230, "heat": 90, "vent": 25, "note": "強火力快速穿透高密度生豆，4:00 前達 150°C"},
            {"name": "梅納爬升", "start_sec": 231, "end_sec": 360, "heat": 72, "vent": 38, "note": "保持較高 RoR 避免失速"},
            {"name": "一爆控溫", "start_sec": 361, "end_sec": 465, "heat": 55, "vent": 55, "note": "一爆前降火並加強排風保持乾淨度"},
            {"name": "果酸發展", "start_sec": 466, "end_sec": 535, "heat": 40, "vent": 68, "note": "短發展 1:25、208°C 果斷下豆冷卻"},
        ],
        "knots": [
            (0, 202.0), (40, 116.0), (75, 98.0), (120, 110.0),
            (180, 131.0), (240, 150.0), (315, 171.0), (390, 186.5),
            (450, 196.0), (495, 202.5), (535, 208.0),
        ],
    },
    {
        "id": "ethiopia-yirgacheffe-washed-light",
        "name": "衣索比亞 耶加雪菲 水洗 — 北歐淺焙",
        "subtitle": "白色茉莉花香・檸檬佛手柑・茶感清甜",
        "featured": True,
        "origin": "衣索比亞 (Ethiopia)",
        "region_group": "非洲",
        "bean_type": "耶加雪菲 G1 水洗 (Heirloom 原生種)",
        "process": "水洗 (Washed)",
        "density": "硬豆 SHG (1,850–2,150m，粒徑較小)",
        "roast_level": "light",
        "roast_level_label": "淺焙",
        "tags": ["衣索比亞", "耶加雪菲", "水洗", "淺焙", "極硬豆 SHB"],
        "batch_size_g": 320,
        "charge_temp": 198,
        "tp_target": {"t": 72, "bt": 97},
        "dry_end_target": {"t": 225, "bt": 150},
        "fc_start_target": {"t": 425, "bt": 195},
        "drop_temp": 205,
        "total_time_sec": 495,
        "dtr_target": "12% – 14.5% (約 1:05 – 1:15)",
        "flavor_notes": [
            "撲鼻茉莉花、橙花與白桃香氣",
            "細緻檸檬、佛手柑明亮果酸",
            "如伯爵紅茶般輕盈滑順的茶感尾韻",
        ],
        "roasting_logic": (
            "水洗耶加雪菲豆粒小但海拔極高、質地堅硬，香氣屬於高揮發性花香與柑橘調，因此採用「高效率快烘」：\n"
            "1. **快脫水不悶味**：198°C 入豆，維持高效率升溫於 3:45 左右轉黃，避免花香被長時間低溫悶散。\n"
            "2. **順暢梅納、不急收火**：梅納期維持 10→8°C/min 平滑遞減，保留高甜度與乾淨度。\n"
            "3. **短發展鎖住花香**：約 7:05 一爆（195°C），發展僅 1分10秒（DTR ~14%）即在 205°C 下豆，確保花香不被焦糖苦味覆蓋。"
        ),
        "skywalker_tips": [
            "衣索比亞豆粒小、銀皮多，進入梅納中段後可同步開「過濾排煙扇 (Filter)」並拉高排風至 55–70%。",
            "建議豆量 300–350g，能讓黑武士維持足夠的 RoR 爬升力道。",
        ],
        "stages": [
            {"name": "快速回溫", "start_sec": 0, "end_sec": 25, "heat": 50, "vent": 20, "note": "短悶蒸避免豆表燒焦"},
            {"name": "快節奏脫水", "start_sec": 26, "end_sec": 220, "heat": 90, "vent": 25, "note": "高火低風快速完成脫水，3:45 達轉黃 150°C"},
            {"name": "花香梅納", "start_sec": 221, "end_sec": 345, "heat": 72, "vent": 40, "note": "平穩降火、加強對流排出銀皮"},
            {"name": "一爆細控", "start_sec": 346, "end_sec": 430, "heat": 52, "vent": 58, "note": "柔和進入一爆，避免 RoR 陡降"},
            {"name": "淺焙收尾", "start_sec": 431, "end_sec": 495, "heat": 38, "vent": 70, "note": "發展約 70 秒、205°C 下豆立即冷卻"},
        ],
        "knots": [
            (0, 198.0), (40, 114.0), (72, 97.0), (120, 112.0),
            (175, 133.0), (225, 150.0), (295, 171.0), (365, 186.0),
            (425, 195.0), (465, 200.5), (495, 205.0),
        ],
    },
    {
        "id": "ethiopia-natural-light-medium",
        "name": "衣索比亞 耶加雪菲 / 古吉 日曬 — 中淺焙",
        "subtitle": "熟藍莓・草莓果醬・熱帶水果酒香",
        "featured": False,
        "origin": "衣索比亞 (Ethiopia)",
        "region_group": "非洲",
        "bean_type": "古吉 / 耶加雪菲 G1 日曬",
        "process": "日曬 (Natural)",
        "density": "硬豆 SHG (表層含糖量高)",
        "roast_level": "light_medium",
        "roast_level_label": "中淺焙",
        "tags": ["衣索比亞", "耶加雪菲", "日曬", "中淺焙"],
        "batch_size_g": 350,
        "charge_temp": 185,
        "tp_target": {"t": 80, "bt": 92},
        "dry_end_target": {"t": 250, "bt": 148},
        "fc_start_target": {"t": 465, "bt": 194},
        "drop_temp": 207,
        "total_time_sec": 555,
        "dtr_target": "15% – 17% (約 1:25 – 1:35)",
        "flavor_notes": [
            "奔放熟藍莓、草莓果醬與水蜜桃甜香",
            "圓潤多汁的莓果酸質",
            "發酵酒香乾淨無雜味",
        ],
        "roasting_logic": (
            "日曬豆表層附著較多果膠糖分，極易在高入豆溫時焦化出苦澀焦斑（Scorching）。\n"
            "1. **溫和入豆（185°C）**：降低入豆溫與初期火力，溫柔度過脫水期。\n"
            "2. **乾淨對流排氣**：梅納期排風略高於水洗豆（40%→55%），帶走發酵雜氣，只留純淨果香。\n"
            "3. **提早一爆注意**：日曬豆通常比水洗豆提早 2–3°C 進入一爆（約 194°C），一爆後穩住 1分30秒下豆，甜感爆發。"
        ),
        "skywalker_tips": [
            "日曬豆最怕前段大火燒焦表皮，入豆溫切忌高於 190°C。",
            "一爆來得較早且聲音略分散，建議 188°C 起就先微調降火準備。",
        ],
        "stages": [
            {"name": "溫和悶蒸", "start_sec": 0, "end_sec": 40, "heat": 35, "vent": 20, "note": "低溫溫和吸熱，保護日曬高糖分豆表"},
            {"name": "平穩脫水", "start_sec": 41, "end_sec": 245, "heat": 80, "vent": 28, "note": "穩定升溫至 148°C 轉黃"},
            {"name": "果醬梅納", "start_sec": 246, "end_sec": 370, "heat": 65, "vent": 42, "note": "適度排風吹散發酵雜味，累積莓果甜香"},
            {"name": "一爆緩衝", "start_sec": 371, "end_sec": 475, "heat": 48, "vent": 58, "note": "日曬一爆較早（~194°C），提前降火"},
            {"name": "果甜發展", "start_sec": 476, "end_sec": 555, "heat": 36, "vent": 70, "note": "發展 1:30 至 207°C 下豆"},
        ],
        "knots": [
            (0, 185.0), (45, 106.0), (80, 92.0), (125, 104.0),
            (185, 126.0), (250, 148.0), (325, 168.0), (400, 183.5),
            (465, 194.0), (510, 201.0), (555, 207.0),
        ],
    },
    {
        "id": "guatemala-antigua-shb-medium",
        "name": "瓜地馬拉 安提瓜 / 薇薇特南果 — 均衡中焙",
        "subtitle": "太妃糖・烤杏仁・溫和蘋果酸・牛奶巧克力",
        "featured": False,
        "origin": "瓜地馬拉 (Guatemala)",
        "region_group": "中南美",
        "bean_type": "安提瓜 / 薇薇特南果 SHB (波旁/卡杜拉)",
        "process": "水洗 (Washed)",
        "density": "極硬豆 SHB (1,500–1,800m)",
        "roast_level": "medium",
        "roast_level_label": "中焙",
        "tags": ["中南美", "極硬豆 SHB", "水洗", "中焙"],
        "batch_size_g": 350,
        "charge_temp": 196,
        "tp_target": {"t": 80, "bt": 95},
        "dry_end_target": {"t": 260, "bt": 150},
        "fc_start_target": {"t": 490, "bt": 198},
        "drop_temp": 214,
        "total_time_sec": 605,
        "dtr_target": "18% – 20% (約 1:50 – 2:00)",
        "flavor_notes": [
            "濃郁太妃糖、焦糖與牛奶巧克力",
            "烤杏仁、榛果香氣",
            "圓潤熟蘋果甜酸，整體極致平衡",
        ],
        "roasting_logic": (
            "瓜地馬拉火山極硬豆質地紮實，是經典的均衡型中焙代表：\n"
            "採標準「前強、中穩、後緩」曲線，讓梅納期佔比達 38% 左右以充分發展堅果與巧克力香氣；一爆（198°C）後穩住發展 1分55秒至 214°C，既有火山豆特有的優雅餘韻，又有極佳的甜厚口感。"
        ),
        "skywalker_tips": [
            "很適合作為黑武士新機校準或日常口糧豆的基準曲線。",
            "一爆聲音非常規則清脆，可藉此練習穩控 DTR 18–20%。",
        ],
        "stages": [
            {"name": "入豆回溫", "start_sec": 0, "end_sec": 35, "heat": 40, "vent": 20, "note": "溫和開局"},
            {"name": "均勻脫水", "start_sec": 36, "end_sec": 250, "heat": 82, "vent": 25, "note": "4:20 左右穩定轉黃"},
            {"name": "焦糖梅納", "start_sec": 251, "end_sec": 380, "heat": 68, "vent": 35, "note": "適度拉長梅納堆疊太妃糖與堅果甜感"},
            {"name": "一爆控火", "start_sec": 381, "end_sec": 500, "heat": 52, "vent": 55, "note": "平穩切入一爆，開風清煙"},
            {"name": "平衡發展", "start_sec": 501, "end_sec": 605, "heat": 38, "vent": 68, "note": "DTR ~19%、214°C 下豆"},
        ],
        "knots": [
            (0, 196.0), (45, 110.0), (80, 95.0), (125, 106.0),
            (190, 127.0), (260, 150.0), (340, 170.0), (415, 186.0),
            (490, 198.0), (550, 207.0), (605, 214.0),
        ],
    },
    {
        "id": "colombia-huila-washed-medium",
        "name": "哥倫比亞 薇拉 水洗 — 香甜中焙",
        "subtitle": "焦糖柑橘・紅糖甜感・奶油般滑順口感",
        "featured": False,
        "origin": "哥倫比亞 (Colombia)",
        "region_group": "中南美",
        "bean_type": "薇拉 Supremo / Excelso (卡杜拉/粉紅波旁)",
        "process": "水洗 (Washed)",
        "density": "中高密度 (1,500–1,750m)",
        "roast_level": "medium",
        "roast_level_label": "中焙",
        "tags": ["中南美", "水洗", "中焙"],
        "batch_size_g": 350,
        "charge_temp": 192,
        "tp_target": {"t": 80, "bt": 94},
        "dry_end_target": {"t": 255, "bt": 150},
        "fc_start_target": {"t": 480, "bt": 198},
        "drop_temp": 212,
        "total_time_sec": 585,
        "dtr_target": "17% – 19% (約 1:40 – 1:50)",
        "flavor_notes": [
            "紅糖、焦糖與熟橘子甜酸",
            "圓潤奶油感與核果香氣",
            "手沖與拿鐵基底皆宜的全能豆",
        ],
        "roasting_logic": (
            "哥倫比亞豆體較大、質地比肯亞略鬆軟些，入豆溫抓 192°C 即可。\n"
            "重點在維持中段（150→195°C）的穩定推力，避免 RoR 過早衰退，一爆後發展約 1分45秒（DTR ~18%）於 212°C 下豆，呈現最迷人的焦糖與甜橘平衡。"
        ),
        "skywalker_tips": [
            "哥倫比亞豆大顆蓄熱好，一爆開始後升溫慣性較強，記得準時降火至 38–42%。",
        ],
        "stages": [
            {"name": "溫和入豆", "start_sec": 0, "end_sec": 35, "heat": 38, "vent": 20, "note": "避免大顆豆表過熱"},
            {"name": "穩定脫水", "start_sec": 36, "end_sec": 250, "heat": 80, "vent": 25, "note": "約 4:15 達轉黃 150°C"},
            {"name": "甜感梅納", "start_sec": 251, "end_sec": 380, "heat": 65, "vent": 38, "note": "平穩爬升累積焦糖紅糖香氣"},
            {"name": "一爆轉折", "start_sec": 381, "end_sec": 495, "heat": 48, "vent": 55, "note": "降火拉風平順度過一爆"},
            {"name": "中焙收尾", "start_sec": 496, "end_sec": 585, "heat": 36, "vent": 68, "note": "DTR ~18%、212°C 下豆"},
        ],
        "knots": [
            (0, 192.0), (45, 108.0), (80, 94.0), (125, 105.0),
            (190, 127.0), (255, 150.0), (330, 170.0), (405, 186.0),
            (480, 198.0), (535, 206.0), (585, 212.0),
        ],
    },
    {
        "id": "brazil-cerrado-medium-dark",
        "name": "巴西 喜拉朵 日曬 — 醇厚中深焙",
        "subtitle": "烤榛果・黑巧克力・極低酸・義式拿鐵首選",
        "featured": False,
        "origin": "巴西 (Brazil)",
        "region_group": "中南美",
        "bean_type": "喜拉朵 NY2 (黃波旁 / 蒙多諾沃)",
        "process": "日曬 / 去果皮日曬 (Natural / Pulped)",
        "density": "軟豆 (900–1,200m，密度較低)",
        "roast_level": "medium_dark",
        "roast_level_label": "中深焙",
        "tags": ["中南美", "日曬", "中深焙", "義式"],
        "batch_size_g": 350,
        "charge_temp": 182,
        "tp_target": {"t": 85, "bt": 90},
        "dry_end_target": {"t": 265, "bt": 148},
        "fc_start_target": {"t": 495, "bt": 195},
        "drop_temp": 219,
        "total_time_sec": 635,
        "dtr_target": "21% – 23% (約 2:15 – 2:25)",
        "flavor_notes": [
            "濃郁烤榛果、花生糖與 70% 黑巧克力",
            "近乎無酸，甜厚滑順",
            "加牛奶拿鐵或單品美式都極具存在感",
        ],
        "roasting_logic": (
            "巴西低海拔軟豆孔隙大、導熱快，入豆溫必須放低至 182°C，否則外層瞬間焦苦而中心還沒發展。\n"
            "全程採溫柔拉長的梅納與發展期：一爆（約 195°C，聲音較低沉分散）後保持微火與高排風，讓焦糖化充分推進至 219°C（二爆前緣），帶出極致濃厚的堅果巧克力甜感。"
        ),
        "skywalker_tips": [
            "巴西軟豆很容易吸熱太快，脫水期火力 75% 就非常夠用。",
            "215°C 後煙量會明顯增加，務必將「排風」開到 75–85% 並開啟「過濾排煙扇 (Filter)」。",
        ],
        "stages": [
            {"name": "低溫入豆", "start_sec": 0, "end_sec": 40, "heat": 30, "vent": 20, "note": "保護軟豆豆表不焦黑"},
            {"name": "柔和脫水", "start_sec": 41, "end_sec": 260, "heat": 75, "vent": 25, "note": "溫和爬溫至 4:25 轉黃"},
            {"name": "醇厚梅納", "start_sec": 261, "end_sec": 400, "heat": 62, "vent": 38, "note": "拉長梅納反應累積堅果與可可脂香氣"},
            {"name": "一爆慢烘", "start_sec": 401, "end_sec": 520, "heat": 45, "vent": 58, "note": "穩步降火進入一爆，保持排氣乾淨"},
            {"name": "深焦糖發展", "start_sec": 521, "end_sec": 635, "heat": 35, "vent": 78, "note": "發展至 DTR ~22%、219°C（二爆前）下豆"},
        ],
        "knots": [
            (0, 182.0), (45, 104.0), (85, 90.0), (130, 102.0),
            (195, 124.0), (265, 148.0), (345, 168.0), (425, 184.0),
            (495, 195.0), (565, 208.0), (635, 219.0),
        ],
    },
    {
        "id": "sumatra-mandheling-dark",
        "name": "印尼 蘇門答臘 黃金曼特寧 — 經典深焙",
        "subtitle": "雪松草本・焦糖甘草回甘・極致厚實脂感",
        "featured": False,
        "origin": "印尼 (Indonesia)",
        "region_group": "亞洲",
        "bean_type": "蘇門答臘 黃金曼特寧 G1 (亞齊/林東)",
        "process": "濕刨法 (Wet-Hulled / Giling Basah)",
        "density": "厚豆壁・水分分布特殊",
        "roast_level": "dark",
        "roast_level_label": "深焙",
        "tags": ["亞洲", "深焙", "濕刨法", "低酸"],
        "batch_size_g": 350,
        "charge_temp": 180,
        "tp_target": {"t": 90, "bt": 88},
        "dry_end_target": {"t": 280, "bt": 150},
        "fc_start_target": {"t": 515, "bt": 200},
        "drop_temp": 225,
        "total_time_sec": 680,
        "dtr_target": "23% – 25% (約 2:40 – 2:50，微入二爆)",
        "flavor_notes": [
            "濃厚雪松木質、藥草與香料氣息",
            "苦甜黑巧克力、甘草持久回甘",
            "如糖漿般厚重黏稠的 Body，零尖酸",
        ],
        "roasting_logic": (
            "濕刨法曼特寧組織較厚且含水特性不同於水洗豆，若高溫急烘極易「外焦內生、出現土腥雜味」。\n"
            "1. **低溫慢脫水**：180°C 入豆、慢速將脫水拉長至 4:40，讓厚實豆壁由內而外徹底脫水熟透。\n"
            "2. **高排風去除雜味**：梅納後期與一爆後大幅提高排風（65%→85%）並全開過濾扇，徹底抽走濕刨法的土味與深焙煙氣。\n"
            "3. **剛入二爆即下豆**：約 223–225°C 聽到細碎密集如「米花」的二爆初聲時立即下豆強制冷卻，避免焦油苦味過重。"
        ),
        "skywalker_tips": [
            "深焙接近二爆時豆子放熱強烈且容易升溫失控，218°C 起務必將火力降至 25–30% 並全開排風！",
            "下豆前先準備好冷卻，一聽到二爆初響就按「下豆 Drop」並確保冷卻風扇 100% 運轉，切勿離開機台旁。",
        ],
        "stages": [
            {"name": "低溫慢蒸", "start_sec": 0, "end_sec": 45, "heat": 30, "vent": 20, "note": "低溫讓厚豆壁均勻吸熱"},
            {"name": "深層脫水", "start_sec": 46, "end_sec": 275, "heat": 74, "vent": 28, "note": "慢速脫水至 4:40 達 150°C，消除土腥雜味"},
            {"name": "厚實梅納", "start_sec": 276, "end_sec": 420, "heat": 62, "vent": 42, "note": "紮實堆疊木質香料與醇厚度"},
            {"name": "一爆排煙", "start_sec": 421, "end_sec": 550, "heat": 46, "vent": 65, "note": "一爆後大幅開風並啟動過濾排煙扇"},
            {"name": "二爆初響收尾", "start_sec": 551, "end_sec": 680, "heat": 30, "vent": 85, "note": "低火控溫緩步推至 225°C 初入二爆立即下豆冷卻"},
        ],
        "knots": [
            (0, 180.0), (50, 102.0), (90, 88.0), (140, 100.0),
            (210, 124.0), (280, 150.0), (360, 171.0), (440, 187.5),
            (515, 200.0), (600, 214.0), (680, 225.0),
        ],
    },
]


def get_all_profiles() -> List[Dict[str, Any]]:
    result: List[Dict[str, Any]] = []
    for p in RAW_PROFILES:
        item = {k: v for k, v in p.items() if k != "knots"}
        item["curve"] = _build_curve(p["knots"], p["stages"], step=5)
        result.append(item)
    return result


def get_profile_by_id(profile_id: str) -> Dict[str, Any] | None:
    for p in get_all_profiles():
        if p["id"] == profile_id:
            return p
    return None
