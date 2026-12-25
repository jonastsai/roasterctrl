// Auto-synced calibrated Black Knight (Skywalker V1) preset profiles
export interface ProfileStage {
  name: string;
  start_sec: number;
  end_sec: number;
  heat: number;
  vent: number;
  note: string;
}

export interface CurvePoint {
  t: number;
  bt: number;
  ror: number;
  heat: number;
  vent: number;
}

export interface RoastProfile {
  id: string;
  name: string;
  subtitle: string;
  featured: boolean;
  origin: string;
  region_group: string;
  bean_type: string;
  process: string;
  density: string;
  roast_level: string;
  roast_level_label: string;
  tags: string[];
  batch_size_g: number;
  charge_temp: number;
  tp_target: { t: number; bt: number };
  dry_end_target: { t: number; bt: number };
  fc_start_target: { t: number; bt: number };
  drop_temp: number;
  total_time_sec: number;
  dtr_target: string;
  flavor_notes: string[];
  roasting_logic: string;
  skywalker_tips: string[];
  stages: ProfileStage[];
  curve: CurvePoint[];
}

interface RawProfile extends Omit<RoastProfile, "curve"> {
  knots: [number, number][];
}

function buildCurve(knots: [number, number][], stages: ProfileStage[], step = 5): CurvePoint[] {
  const xs = knots.map((k) => k[0]);
  const ys = knots.map((k) => k[1]);
  const n = xs.length;
  const m = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      m[i] = (ys[1] - ys[0]) / Math.max(1, xs[1] - xs[0]);
    } else if (i === n - 1) {
      m[i] = (ys[n - 1] - ys[n - 2]) / Math.max(1, xs[n - 1] - xs[n - 2]);
    } else {
      const d0 = (ys[i] - ys[i - 1]) / Math.max(1, xs[i] - xs[i - 1]);
      const d1 = (ys[i + 1] - ys[i]) / Math.max(1, xs[i + 1] - xs[i]);
      m[i] = d0 * d1 <= 0 ? 0 : 0.5 * (d0 + d1);
    }
  }
  const evalBt = (t: number): number => {
    if (t <= xs[0]) return ys[0];
    if (t >= xs[n - 1]) return ys[n - 1];
    for (let i = 0; i < n - 1; i++) {
      if (xs[i] <= t && t <= xs[i + 1]) {
        const h = xs[i + 1] - xs[i];
        const s = (t - xs[i]) / h;
        const s2 = s * s;
        const s3 = s2 * s;
        return (
          (2 * s3 - 3 * s2 + 1) * ys[i] +
          (s3 - 2 * s2 + s) * h * m[i] +
          (-2 * s3 + 3 * s2) * ys[i + 1] +
          (s3 - s2) * h * m[i + 1]
        );
      }
    }
    return ys[n - 1];
  };
  const stageHV = (t: number): [number, number] => {
    let hv: [number, number] = [70, 30];
    for (const st of stages) {
      if (st.start_sec <= t && t <= st.end_sec) return [st.heat, st.vent];
      if (t > st.end_sec) hv = [st.heat, st.vent];
    }
    return hv;
  };
  const points: CurvePoint[] = [];
  const tEnd = xs[n - 1];
  for (let t = 0; t <= tEnd; t += step) {
    const bt = evalBt(t);
    let ror = 0;
    if (t >= 65) {
      const tp = Math.max(0, t - 10);
      const tn = Math.min(tEnd, t + 10);
      ror = ((evalBt(tn) - evalBt(tp)) / Math.max(1, tn - tp)) * 60;
      ror = Math.max(0, Math.min(25, ror));
    }
    const [heat, vent] = stageHV(t);
    points.push({
      t,
      bt: Math.round(bt * 10) / 10,
      ror: Math.round(ror * 10) / 10,
      heat,
      vent,
    });
  }
  return points;
}

const RAW_PROFILES: RawProfile[] = [
  {
    "id": "kenya-aa-shb-medium",
    "name": "肯亞 AA / SL28 高山極硬豆 — 經典中焙（實測防失速版）",
    "subtitle": "黑醋栗・烏梅酸甜・黑糖可可尾韻・穩進一爆不卡溫",
    "featured": true,
    "origin": "肯亞 (Kenya)",
    "region_group": "非洲",
    "bean_type": "肯亞 AA / AB (SL28, SL34)",
    "process": "雙重水洗 (Washed)",
    "density": "極硬豆 SHB (1,700–2,000m)",
    "roast_level": "medium",
    "roast_level_label": "中焙",
    "tags": [
      "肯亞",
      "極硬豆 SHB",
      "水洗",
      "中焙",
      "推薦"
    ],
    "batch_size_g": 320,
    "charge_temp": 188,
    "tp_target": {
      "t": 75,
      "bt": 136
    },
    "dry_end_target": {
      "t": 180,
      "bt": 155
    },
    "fc_start_target": {
      "t": 435,
      "bt": 198
    },
    "drop_temp": 212,
    "total_time_sec": 540,
    "dtr_target": "18% – 21% (約 1:40 – 1:55)",
    "flavor_notes": [
      "黑醋栗、熟烏梅果香",
      "圓潤酸甜不咬口（柔和磷酸感）",
      "黑糖、可可與焦糖甜感",
      "飽滿厚實的 Body 與乾淨尾韻"
    ],
    "roasting_logic": "本曲線已依本台黑武士實測肯亞豆數據校準，**專門解決肯亞極硬豆在 190–198°C 容易卡溫進不去一爆的問題**：\n1. **穩健蓄能脫水**：188°C 入豆悶蒸 35 秒後，以 82% 火力、25% 低排風穩定升溫穿透硬豆芯。\n2. **一爆前保火控風（關鍵防失速）**：梅納期維持 72% 火 / 32% 風；進入 185–198°C 一爆前衝刺段，**火力保持 66%、排風壓在 38% 以內**，確保 RoR 維持 6.5–8°C/min 俐落衝進一爆（約 198–199°C）。\n3. **平穩中焙發展**：確認進入一爆後才降至 56% 火 / 46% 風，尾段 50% 火 / 52% 風穩推約 1分45秒（DTR ~19.5%）於 212°C 下豆，酸甜飽滿零失速！",
    "skywalker_tips": [
      "【本機實測】肯亞豆在一爆前最忌排風開超過 45% 或火力掉到 55% 以下，否則紅外線熱能會被抽空卡在 193–195°C。",
      "一爆聲音是最佳基準：本機肯亞多在 196–199.5°C 開始一爆，聽到清脆一爆聲即按「一爆開始 (FCs)」，密集時按「一爆密集 (FCr)」。",
      "若這鍋豆量較重（350–400g）導致 7:15 時還沒一爆，可暫時切手動維持 64–66% 火 / 38% 風，等聽到一爆再降火。"
    ],
    "stages": [
      {
        "name": "悶蒸回溫",
        "start_sec": 0,
        "end_sec": 35,
        "heat": 40,
        "vent": 20,
        "note": "入豆後短暫悶蒸，讓極硬豆均勻吸熱不焦表"
      },
      {
        "name": "穩健脫水",
        "start_sec": 36,
        "end_sec": 210,
        "heat": 82,
        "vent": 25,
        "note": "強勁蓄熱穿透硬豆芯，維持低排風鎖住熱能"
      },
      {
        "name": "梅納蓄能",
        "start_sec": 211,
        "end_sec": 340,
        "heat": 72,
        "vent": 32,
        "note": "穩定堆疊焦糖甜香，保持 RoR 8–9.5°C/min"
      },
      {
        "name": "衝刺一爆（防失速）",
        "start_sec": 341,
        "end_sec": 450,
        "heat": 66,
        "vent": 38,
        "note": "保火控風以 6.5–8°C/min 俐落衝過 195–199°C 一爆門檻"
      },
      {
        "name": "一爆密集控溫",
        "start_sec": 451,
        "end_sec": 500,
        "heat": 56,
        "vent": 46,
        "note": "進入一爆後溫和降火開風，保持 5–6°C/min 順暢推進"
      },
      {
        "name": "中焙甜感發展",
        "start_sec": 501,
        "end_sec": 540,
        "heat": 50,
        "vent": 52,
        "note": "平順收尾至 DTR ~19.5%、212°C 下豆並立即冷卻"
      }
    ],
    "knots": [
      [
        0,
        188.0
      ],
      [
        40,
        148.0
      ],
      [
        75,
        136.0
      ],
      [
        120,
        143.0
      ],
      [
        180,
        155.0
      ],
      [
        240,
        166.5
      ],
      [
        300,
        177.0
      ],
      [
        365,
        187.5
      ],
      [
        435,
        198.0
      ],
      [
        490,
        205.5
      ],
      [
        540,
        212.0
      ]
    ]
  },
  {
    "id": "kenya-aa-shb-slow-medium",
    "name": "肯亞 AA / PB 極硬豆 — 慢烘厚實中焙（實測防卡溫 10:30）",
    "subtitle": "深層烘透大顆粒與圓豆 PB・濃厚烏梅酒感・穩過一爆",
    "featured": false,
    "origin": "肯亞 (Kenya)",
    "region_group": "非洲",
    "bean_type": "肯亞 AA / PB 圓豆 極硬豆 (SL28, SL34)",
    "process": "雙重水洗 (Washed)",
    "density": "極硬豆 SHB (顆粒大或高密度圓豆 PB)",
    "roast_level": "medium",
    "roast_level_label": "中焙",
    "tags": [
      "肯亞",
      "極硬豆 SHB",
      "水洗",
      "中焙"
    ],
    "batch_size_g": 350,
    "charge_temp": 186,
    "tp_target": {
      "t": 85,
      "bt": 130
    },
    "dry_end_target": {
      "t": 200,
      "bt": 150
    },
    "fc_start_target": {
      "t": 495,
      "bt": 197
    },
    "drop_temp": 213,
    "total_time_sec": 630,
    "dtr_target": "20% – 22% (約 2:05 – 2:20)",
    "flavor_notes": [
      "深沉黑醋栗果醬與陳年烏梅甜香",
      "大幅柔化尖酸，焦糖與黑可可厚實感顯著",
      "大顆 AA 或圓豆 PB 豆芯完全熟透、冷掉依然甜潤不澀"
    ],
    "roasting_logic": "依本機實測肯亞 PB 慢烘曲線重新校準，專為**大顆粒肯亞 AA、高密度圓豆 PB 或 350–400g 較大鍋量**設計：\n1. **深層脫水與梅納（~8:15 一爆）**：以 78% 脫水、68% 梅納穩步拉長熱穿透時間，讓豆芯徹底熟透。\n2. **消除舊版 190°C 卡溫陷阱**：將原本過早收火的階段改為 **64% 火力 / 38% 排風** 一路穩推過 197°C 一爆，保證 RoR 維持 6–7°C/min 不掉溫。\n3. **厚實發展（DTR ~21%）**：一爆後改用 **54% 火 / 48% 風**（取代原本會倒退溫的 35%/70%），平穩發展 2分15秒至 213°C 下豆。",
    "skywalker_tips": [
      "【本機實測修正】肯亞 PB 圓豆蓄熱更緊密，8:00 前後切勿把排風拉破 45%，維持 64% 火 / 38% 風可一次順進一爆。",
      "實測證明本機一爆後若開到 70% 風配 35% 火會直接掉溫，新版 54% 火 / 48% 風可穩定維持 4.5–5.5°C/min 發展。"
    ],
    "stages": [
      {
        "name": "溫和悶蒸",
        "start_sec": 0,
        "end_sec": 40,
        "heat": 38,
        "vent": 20,
        "note": "讓大顆硬豆與 PB 圓豆均勻預溫"
      },
      {
        "name": "深層脫水",
        "start_sec": 41,
        "end_sec": 250,
        "heat": 78,
        "vent": 25,
        "note": "實測 78/25 升溫紮實均勻，徹底乾燥豆芯"
      },
      {
        "name": "厚實梅納",
        "start_sec": 251,
        "end_sec": 390,
        "heat": 68,
        "vent": 32,
        "note": "拉長梅納堆疊焦糖與醇厚度，保持 RoR 7.5–8.5"
      },
      {
        "name": "穩推一爆（防卡溫）",
        "start_sec": 391,
        "end_sec": 515,
        "heat": 64,
        "vent": 38,
        "note": "絕不過早收火開大風，保持 6–7°C/min 穩健跨過一爆"
      },
      {
        "name": "飽滿中焙發展",
        "start_sec": 516,
        "end_sec": 630,
        "heat": 54,
        "vent": 48,
        "note": "一爆後以 54/48 平順發展約 2:15 至 213°C 下豆"
      }
    ],
    "knots": [
      [
        0,
        186.0
      ],
      [
        45,
        142.0
      ],
      [
        85,
        130.0
      ],
      [
        135,
        138.0
      ],
      [
        200,
        150.0
      ],
      [
        265,
        162.0
      ],
      [
        345,
        174.5
      ],
      [
        425,
        186.0
      ],
      [
        495,
        197.0
      ],
      [
        565,
        205.5
      ],
      [
        630,
        213.0
      ]
    ]
  },
  {
    "id": "kenya-ab-shb-light-medium",
    "name": "肯亞 AA/AB 高山極硬豆 — 明亮中淺焙（實測防失速版）",
    "subtitle": "鮮明洛神・紅醋栗果汁感・明亮花果酸・高動能進一爆",
    "featured": false,
    "origin": "肯亞 (Kenya)",
    "region_group": "非洲",
    "bean_type": "肯亞 AA / AB (SL28, Ruiru 11)",
    "process": "雙重水洗 (Washed)",
    "density": "極硬豆 SHB (1,750–2,000m)",
    "roast_level": "light_medium",
    "roast_level_label": "中淺焙",
    "tags": [
      "肯亞",
      "極硬豆 SHB",
      "水洗",
      "中淺焙"
    ],
    "batch_size_g": 320,
    "charge_temp": 192,
    "tp_target": {
      "t": 70,
      "bt": 140
    },
    "dry_end_target": {
      "t": 150,
      "bt": 155
    },
    "fc_start_target": {
      "t": 405,
      "bt": 198
    },
    "drop_temp": 207,
    "total_time_sec": 485,
    "dtr_target": "15% – 17% (約 1:15 – 1:25)",
    "flavor_notes": [
      "鮮明洛神花、紅醋栗與葡萄柚酸質",
      "清透多汁（Juicy）口感",
      "尾韻帶淡淡蔗糖甜香"
    ],
    "roasting_logic": "中淺焙肯亞最需要「充足前段動能＋俐落清脆的一爆」：\n1. **高動能起手**：192°C 入豆，以 85% 火 / 25% 風迅速累積熱穿透，梅納期維持 74% 火 / 32% 風。\n2. **高推力跨一爆**：一爆前保持 **68% 火 / 38% 風**，讓肯亞硬豆以 7.5–8.5°C/min 俐落進一爆（約 6:45 @ 198°C），完全杜絕拖溫變呆板。\n3. **果酸短發展**：一爆後切至 **54% 火 / 48% 風** 精準發展 1分20秒（DTR ~16.5%），於 207°C 果斷下豆，保留最鮮活的莓果果汁感！",
    "skywalker_tips": [
      "【本機實測】85/25 → 74/32 → 68/38 的動能階梯最能把肯亞中淺焙烘透又不拖泥帶水。",
      "下豆溫偏低時更需確保一爆聲音清脆密集；若希望酸度再柔和些，可多留 10–15 秒到 209°C 下豆。"
    ],
    "stages": [
      {
        "name": "短暫悶蒸",
        "start_sec": 0,
        "end_sec": 30,
        "heat": 45,
        "vent": 20,
        "note": "快速回穩鍋溫"
      },
      {
        "name": "高能脫水",
        "start_sec": 31,
        "end_sec": 200,
        "heat": 85,
        "vent": 25,
        "note": "強火力快速穿透高密度生豆，建立充沛熱動能"
      },
      {
        "name": "高動能梅納",
        "start_sec": 201,
        "end_sec": 315,
        "heat": 74,
        "vent": 32,
        "note": "保持順暢升溫避免中段軟腳"
      },
      {
        "name": "俐落進一爆（防失速）",
        "start_sec": 316,
        "end_sec": 420,
        "heat": 68,
        "vent": 38,
        "note": "保火控風俐落衝進 198°C 一爆，果酸明亮乾淨"
      },
      {
        "name": "果酸發展收尾",
        "start_sec": 421,
        "end_sec": 485,
        "heat": 54,
        "vent": 48,
        "note": "短發展 1:20、207°C 果斷下豆冷卻"
      }
    ],
    "knots": [
      [
        0,
        192.0
      ],
      [
        35,
        152.0
      ],
      [
        70,
        140.0
      ],
      [
        120,
        149.0
      ],
      [
        180,
        162.0
      ],
      [
        240,
        173.5
      ],
      [
        300,
        183.5
      ],
      [
        360,
        192.0
      ],
      [
        405,
        198.0
      ],
      [
        445,
        202.8
      ],
      [
        485,
        207.0
      ]
    ]
  },
  {
    "id": "ethiopia-yirgacheffe-washed-light",
    "name": "衣索比亞 耶加雪菲 水洗 — 北歐淺焙",
    "subtitle": "白色茉莉花香・檸檬佛手柑・茶感清甜",
    "featured": true,
    "origin": "衣索比亞 (Ethiopia)",
    "region_group": "非洲",
    "bean_type": "耶加雪菲 G1 水洗 (Heirloom 原生種)",
    "process": "水洗 (Washed)",
    "density": "硬豆 SHG (1,850–2,150m，粒徑較小)",
    "roast_level": "light",
    "roast_level_label": "淺焙",
    "tags": [
      "衣索比亞",
      "耶加雪菲",
      "水洗",
      "淺焙",
      "極硬豆 SHB"
    ],
    "batch_size_g": 300,
    "charge_temp": 190,
    "tp_target": {
      "t": 68,
      "bt": 138
    },
    "dry_end_target": {
      "t": 150,
      "bt": 155
    },
    "fc_start_target": {
      "t": 395,
      "bt": 196
    },
    "drop_temp": 204,
    "total_time_sec": 465,
    "dtr_target": "13.5% – 15.5% (約 1:05 – 1:15)",
    "flavor_notes": [
      "撲鼻茉莉花、橙花與白桃香氣",
      "細緻檸檬、佛手柑明亮果酸",
      "如伯爵紅茶般輕盈滑順的茶感尾韻"
    ],
    "roasting_logic": "水洗耶加雪菲粒徑小、高海拔硬質且花香屬高揮發芳香物，採「高效率、高乾淨度快烘」：\n1. **快節奏脫水**：190°C 入豆，以 84% 火 / 25% 風俐落脫水不悶味。\n2. **順暢梅納不失速**：梅納期 72% 火 / 34% 風，一爆前維持 **64% 火 / 40% 風** 兼顧銀皮排氣與升溫動能，確保約 6:35（196°C）清脆進一爆。\n3. **短發展鎖住花香**：一爆後切至 **54% 火 / 50% 風** 精準發展約 1分10秒（DTR ~15%）於 204°C 下豆。",
    "skywalker_tips": [
      "【本機校準】衣索比亞銀皮較多，梅納中段可開啟「過濾排煙扇 (Filter)」輔助抽銀皮，排風維持 40–50% 即可，無需拉到 70% 以免失速。",
      "建議豆量 280–320g，最能展現輕盈花香與茶感。"
    ],
    "stages": [
      {
        "name": "快速回溫",
        "start_sec": 0,
        "end_sec": 25,
        "heat": 45,
        "vent": 20,
        "note": "短悶蒸避免小顆粒豆表焦斑"
      },
      {
        "name": "快節奏脫水",
        "start_sec": 26,
        "end_sec": 195,
        "heat": 84,
        "vent": 25,
        "note": "高效率完成脫水，保留揮發性白花香"
      },
      {
        "name": "花香梅納",
        "start_sec": 196,
        "end_sec": 310,
        "heat": 72,
        "vent": 34,
        "note": "平穩爬升、適度對流帶走銀皮"
      },
      {
        "name": "清透一爆",
        "start_sec": 311,
        "end_sec": 405,
        "heat": 64,
        "vent": 40,
        "note": "保火控風平順進 196°C 一爆，RoR 不斷崖"
      },
      {
        "name": "淺焙鎖香收尾",
        "start_sec": 406,
        "end_sec": 465,
        "heat": 54,
        "vent": 50,
        "note": "發展約 70 秒、204°C 果斷下豆急冷"
      }
    ],
    "knots": [
      [
        0,
        190.0
      ],
      [
        35,
        150.0
      ],
      [
        68,
        138.0
      ],
      [
        120,
        148.0
      ],
      [
        180,
        161.0
      ],
      [
        240,
        172.5
      ],
      [
        300,
        182.5
      ],
      [
        350,
        190.0
      ],
      [
        395,
        196.0
      ],
      [
        430,
        200.2
      ],
      [
        465,
        204.0
      ]
    ]
  },
  {
    "id": "ethiopia-natural-light-medium",
    "name": "衣索比亞 耶加雪菲 / 古吉 日曬 — 中淺焙",
    "subtitle": "熟藍莓・草莓果醬・熱帶水果酒香",
    "featured": false,
    "origin": "衣索比亞 (Ethiopia)",
    "region_group": "非洲",
    "bean_type": "古吉 / 耶加雪菲 G1 日曬・藝伎日曬",
    "process": "日曬 (Natural)",
    "density": "硬豆 SHG (表層含糖量高)",
    "roast_level": "light_medium",
    "roast_level_label": "中淺焙",
    "tags": [
      "衣索比亞",
      "耶加雪菲",
      "日曬",
      "中淺焙"
    ],
    "batch_size_g": 320,
    "charge_temp": 182,
    "tp_target": {
      "t": 78,
      "bt": 134
    },
    "dry_end_target": {
      "t": 195,
      "bt": 154
    },
    "fc_start_target": {
      "t": 440,
      "bt": 194
    },
    "drop_temp": 205,
    "total_time_sec": 525,
    "dtr_target": "15.5% – 17% (約 1:20 – 1:30)",
    "flavor_notes": [
      "奔放熟藍莓、草莓果醬與水蜜桃甜香",
      "圓潤多汁的莓果酸質",
      "發酵酒香乾淨無雜味"
    ],
    "roasting_logic": "已依本機實測「衣索比亞日曬藝伎」數據全面修正，解決舊版 185–194°C 失速拖溫 2 分鐘的問題：\n1. **溫和護表入豆（182°C）**：前 35 秒 36% 悶蒸保護日曬高糖分豆表，接著以 80% 火 / 25% 風平穩脫水。\n2. **順暢進一爆不卡溫**：梅納期 68% 火 / 35% 風（實測可穩跑 8–9°C/min），一爆前維持 **60% 火 / 42% 風**，順利滑進 194°C 一爆，不再被大風抽冷！\n3. **果甜收尾**：一爆後採 **52% 火 / 50% 風** 穩推 1分25秒至 205°C 下豆，果醬甜感與乾淨度兼具。",
    "skywalker_tips": [
      "【本機實測修正】日曬豆一爆約 194°C，切勿在 185°C 就把火力降到 40% 或開到 65% 風，新版 60/42 → 52/50 可穩定滑過一爆。",
      "入豆溫建議 180–185°C，能完整避免日曬豆表皮焦點苦味。"
    ],
    "stages": [
      {
        "name": "溫和悶蒸",
        "start_sec": 0,
        "end_sec": 35,
        "heat": 36,
        "vent": 20,
        "note": "低溫溫和吸熱，保護日曬高糖分豆表"
      },
      {
        "name": "平穩脫水",
        "start_sec": 36,
        "end_sec": 215,
        "heat": 80,
        "vent": 25,
        "note": "穩定升溫穿透豆芯，不焦表"
      },
      {
        "name": "果醬梅納",
        "start_sec": 216,
        "end_sec": 340,
        "heat": 68,
        "vent": 35,
        "note": "實測黃金區間，適度排氣吹散雜味、累積果醬甜香"
      },
      {
        "name": "一爆穩推",
        "start_sec": 341,
        "end_sec": 450,
        "heat": 60,
        "vent": 42,
        "note": "保火控風平順進入 194°C 一爆，杜絕 188°C 卡溫"
      },
      {
        "name": "果甜發展",
        "start_sec": 451,
        "end_sec": 525,
        "heat": 52,
        "vent": 50,
        "note": "發展 1:25 至 205°C 下豆冷卻"
      }
    ],
    "knots": [
      [
        0,
        182.0
      ],
      [
        40,
        144.0
      ],
      [
        78,
        134.0
      ],
      [
        125,
        141.5
      ],
      [
        185,
        152.5
      ],
      [
        245,
        163.5
      ],
      [
        315,
        175.0
      ],
      [
        380,
        185.0
      ],
      [
        440,
        194.0
      ],
      [
        485,
        199.8
      ],
      [
        525,
        205.0
      ]
    ]
  },
  {
    "id": "ethiopia-yirgacheffe-honey-light-medium",
    "name": "衣索比亞 耶加雪菲 蜜處理 — 花蜜中淺焙",
    "subtitle": "白花蜂蜜・水蜜桃・橘子果糖・絲滑甜感",
    "featured": false,
    "origin": "衣索比亞 (Ethiopia)",
    "region_group": "非洲",
    "bean_type": "耶加雪菲 G1 黃蜜／紅蜜 (Heirloom)",
    "process": "蜜處理 (Honey)",
    "density": "硬豆 SHG (表層微果膠糖分)",
    "roast_level": "light_medium",
    "roast_level_label": "中淺焙",
    "tags": [
      "衣索比亞",
      "耶加雪菲",
      "蜜處理",
      "中淺焙"
    ],
    "batch_size_g": 320,
    "charge_temp": 185,
    "tp_target": {
      "t": 75,
      "bt": 136
    },
    "dry_end_target": {
      "t": 185,
      "bt": 155
    },
    "fc_start_target": {
      "t": 430,
      "bt": 195
    },
    "drop_temp": 206,
    "total_time_sec": 515,
    "dtr_target": "15.5% – 17% (約 1:20 – 1:30)",
    "flavor_notes": [
      "龍眼花蜜、水蜜桃與熟柑橘甜香",
      "比水洗更圓潤厚甜、比日曬更乾淨清透",
      "尾韻帶優雅白茶與蔗糖回甘"
    ],
    "roasting_logic": "耶加雪菲蜜處理兼具水洗花香與日曬蜜甜，入豆溫取水洗（190°C）與日曬（182°C）之間的 **185°C**：\n脫水期 82% 火 / 25% 風穩步升溫，梅納期 70% 火 / 34% 風堆疊花蜜香氣；一爆前改以 **62% 火 / 40% 風**（修正舊版過低火力）順暢進 195°C 一爆，後段 **52% 火 / 50% 風** 發展 1分25秒至 206°C 下豆。",
    "skywalker_tips": [
      "蜜處理豆表上色較快，視覺上會比實際焙度深一點，建議以豆溫與一爆時間為主判斷下豆點。",
      "【本機校準】一爆前後排風維持 40→50% 即可保持花香乾淨度，不會過度降溫。"
    ],
    "stages": [
      {
        "name": "溫柔悶蒸",
        "start_sec": 0,
        "end_sec": 35,
        "heat": 38,
        "vent": 20,
        "note": "避免表層果膠焦化"
      },
      {
        "name": "順暢脫水",
        "start_sec": 36,
        "end_sec": 210,
        "heat": 82,
        "vent": 25,
        "note": "穩定穿透豆芯、建立順暢升溫節奏"
      },
      {
        "name": "花蜜梅納",
        "start_sec": 211,
        "end_sec": 335,
        "heat": 70,
        "vent": 34,
        "note": "平順下降 RoR 帶出濃郁花蜜甜感"
      },
      {
        "name": "一爆細控",
        "start_sec": 336,
        "end_sec": 440,
        "heat": 62,
        "vent": 40,
        "note": "穩健進 195°C 一爆，兼顧乾淨度與推力"
      },
      {
        "name": "蜜香發展",
        "start_sec": 441,
        "end_sec": 515,
        "heat": 52,
        "vent": 50,
        "note": "發展 1:25、206°C 下豆冷卻"
      }
    ],
    "knots": [
      [
        0,
        185.0
      ],
      [
        40,
        146.0
      ],
      [
        75,
        136.0
      ],
      [
        125,
        144.0
      ],
      [
        185,
        155.5
      ],
      [
        245,
        166.5
      ],
      [
        310,
        177.5
      ],
      [
        375,
        187.0
      ],
      [
        430,
        195.0
      ],
      [
        475,
        200.8
      ],
      [
        515,
        206.0
      ]
    ]
  },
  {
    "id": "guatemala-antigua-shb-medium",
    "name": "瓜地馬拉 安提瓜 / 薇薇特南果 — 均衡中焙",
    "subtitle": "太妃糖・烤杏仁・溫和蘋果酸・牛奶巧克力",
    "featured": false,
    "origin": "瓜地馬拉 (Guatemala)",
    "region_group": "中南美",
    "bean_type": "安提瓜 / 薇薇特南果 SHB (波旁/卡杜拉)",
    "process": "水洗 (Washed)",
    "density": "極硬豆 SHB (1,500–1,800m)",
    "roast_level": "medium",
    "roast_level_label": "中焙",
    "tags": [
      "中南美",
      "極硬豆 SHB",
      "水洗",
      "中焙"
    ],
    "batch_size_g": 320,
    "charge_temp": 185,
    "tp_target": {
      "t": 75,
      "bt": 136
    },
    "dry_end_target": {
      "t": 185,
      "bt": 155
    },
    "fc_start_target": {
      "t": 440,
      "bt": 197
    },
    "drop_temp": 211,
    "total_time_sec": 545,
    "dtr_target": "18% – 20% (約 1:40 – 1:50)",
    "flavor_notes": [
      "濃郁太妃糖、焦糖與牛奶巧克力",
      "烤杏仁、榛果香氣",
      "圓潤熟蘋果甜酸，整體極致平衡"
    ],
    "roasting_logic": "依本機實測「瓜地馬拉水洗」數據校準：原本 85% 火力會讓 280–300g 偏快（6:06 一爆），調為 **80% 脫水 → 70% 梅納 → 62% 進一爆 → 52% 發展**：\n讓節奏落在最甜美的 7:20 一爆（197°C）、9:05 下豆（211°C，DTR ~19.3%），太妃糖與牛奶巧克力香氣更飽滿平衡。",
    "skywalker_tips": [
      "【本機實測基準線】這條曲線在本機表現非常穩定，非常適合作為日常暖機或口糧豆基準曲線。",
      "實測 70/34 梅納與 52/48 發展可維持教科書般的平滑遞減 RoR。"
    ],
    "stages": [
      {
        "name": "入豆回溫",
        "start_sec": 0,
        "end_sec": 35,
        "heat": 40,
        "vent": 20,
        "note": "溫和開局"
      },
      {
        "name": "均勻脫水",
        "start_sec": 36,
        "end_sec": 215,
        "heat": 80,
        "vent": 25,
        "note": "比 85% 略柔和，均勻脫水不急衝"
      },
      {
        "name": "焦糖梅納",
        "start_sec": 216,
        "end_sec": 345,
        "heat": 70,
        "vent": 34,
        "note": "實測 70/34 穩跑 8.5–9.5°C/min，堆疊太妃糖堅果甜"
      },
      {
        "name": "一爆控火",
        "start_sec": 346,
        "end_sec": 455,
        "heat": 62,
        "vent": 40,
        "note": "平穩切入 197°C 一爆，保持乾淨排氣"
      },
      {
        "name": "平衡發展",
        "start_sec": 456,
        "end_sec": 545,
        "heat": 52,
        "vent": 48,
        "note": "以 5–5.5°C/min 穩推 DTR ~19.3%、211°C 下豆"
      }
    ],
    "knots": [
      [
        0,
        185.0
      ],
      [
        40,
        146.0
      ],
      [
        75,
        136.0
      ],
      [
        125,
        144.0
      ],
      [
        185,
        155.5
      ],
      [
        250,
        167.0
      ],
      [
        315,
        178.0
      ],
      [
        380,
        188.0
      ],
      [
        440,
        197.0
      ],
      [
        495,
        204.5
      ],
      [
        545,
        211.0
      ]
    ]
  },
  {
    "id": "colombia-huila-washed-medium",
    "name": "哥倫比亞 薇拉 水洗 — 香甜中焙",
    "subtitle": "焦糖柑橘・紅糖甜感・奶油般滑順口感",
    "featured": false,
    "origin": "哥倫比亞 (Colombia)",
    "region_group": "中南美",
    "bean_type": "薇拉 Supremo / Excelso (卡杜拉/粉紅波旁)",
    "process": "水洗 (Washed)",
    "density": "中高密度 (1,500–1,750m)",
    "roast_level": "medium",
    "roast_level_label": "中焙",
    "tags": [
      "中南美",
      "水洗",
      "中焙"
    ],
    "batch_size_g": 320,
    "charge_temp": 184,
    "tp_target": {
      "t": 75,
      "bt": 135
    },
    "dry_end_target": {
      "t": 185,
      "bt": 154
    },
    "fc_start_target": {
      "t": 445,
      "bt": 197
    },
    "drop_temp": 210,
    "total_time_sec": 545,
    "dtr_target": "17.5% – 19% (約 1:35 – 1:45)",
    "flavor_notes": [
      "紅糖、焦糖與熟橘子甜酸",
      "圓潤奶油感與核果香氣",
      "手沖與拿鐵基底皆宜的全能豆"
    ],
    "roasting_logic": "哥倫比亞豆體較大、質地比肯亞略鬆軟，入豆溫抓 184°C 溫和起手。\n依本機熱特性將中後段校準為 78% 脫水 → 68% 梅納 → 60% 進一爆（42% 風），避免 RoR 過早衰退；一爆後以 **50% 火 / 50% 風** 發展約 1分40秒（DTR ~18.3%）於 210°C 下豆。",
    "skywalker_tips": [
      "哥倫比亞大顆豆蓄熱性佳，一爆後 50% 火 / 50% 風即可平順推升至 210°C，不易暴衝也不會卡溫。"
    ],
    "stages": [
      {
        "name": "溫和入豆",
        "start_sec": 0,
        "end_sec": 35,
        "heat": 38,
        "vent": 20,
        "note": "避免大顆豆表過熱"
      },
      {
        "name": "穩定脫水",
        "start_sec": 36,
        "end_sec": 220,
        "heat": 78,
        "vent": 25,
        "note": "平穩脫水穿透豆芯"
      },
      {
        "name": "甜感梅納",
        "start_sec": 221,
        "end_sec": 350,
        "heat": 68,
        "vent": 34,
        "note": "平穩爬升累積焦糖紅糖香氣"
      },
      {
        "name": "一爆轉折",
        "start_sec": 351,
        "end_sec": 460,
        "heat": 60,
        "vent": 42,
        "note": "穩健進 197°C 一爆並維持排氣乾淨"
      },
      {
        "name": "中焙收尾",
        "start_sec": 461,
        "end_sec": 545,
        "heat": 50,
        "vent": 50,
        "note": "DTR ~18.3%、210°C 下豆冷卻"
      }
    ],
    "knots": [
      [
        0,
        184.0
      ],
      [
        40,
        145.0
      ],
      [
        75,
        135.0
      ],
      [
        125,
        143.0
      ],
      [
        185,
        154.0
      ],
      [
        250,
        166.0
      ],
      [
        315,
        177.0
      ],
      [
        380,
        187.5
      ],
      [
        445,
        197.0
      ],
      [
        495,
        204.0
      ],
      [
        545,
        210.0
      ]
    ]
  },
  {
    "id": "costa-rica-tarrazu-honey-medium",
    "name": "哥斯大黎加 塔拉珠 紅蜜／黑蜜 — 焦糖蜜甜中焙",
    "subtitle": "焦糖蜂蜜・熟桃李・核果可可・圓潤飽滿",
    "featured": true,
    "origin": "哥斯大黎加 (Costa Rica)",
    "region_group": "中南美",
    "bean_type": "塔拉珠 / 西部谷地 SHB 紅蜜・黑蜜 (卡杜拉/卡杜艾)",
    "process": "蜜處理 (Red / Black Honey)",
    "density": "極硬豆 SHB (1,500–1,800m，高果膠)",
    "roast_level": "medium",
    "roast_level_label": "中焙",
    "tags": [
      "哥斯大黎加",
      "中南美",
      "蜜處理",
      "極硬豆 SHB",
      "中焙"
    ],
    "batch_size_g": 320,
    "charge_temp": 183,
    "tp_target": {
      "t": 78,
      "bt": 134
    },
    "dry_end_target": {
      "t": 190,
      "bt": 154
    },
    "fc_start_target": {
      "t": 445,
      "bt": 196
    },
    "drop_temp": 210,
    "total_time_sec": 550,
    "dtr_target": "18% – 20% (約 1:40 – 1:50)",
    "flavor_notes": [
      "濃郁蜂蜜、紅糖與焦糖蘋果香氣",
      "熟李子、杏桃果醬酸甜",
      "如糖漿般滑順飽滿的口感與堅果尾韻"
    ],
    "roasting_logic": "哥斯大黎加紅蜜／黑蜜生豆表層保留豐富果膠糖分，結合本機熱特性採「護表起手＋中後段保火防失速」：\n1. **中低溫入豆（183°C）＋柔和悶蒸**：前 40 秒 35% 低火護表，再以 78% 脫水讓 SHB 硬豆由內熟透不焦斑。\n2. **穩健焦糖化（DTR ~19%）**：梅納期 68% 火 / 35% 風、一爆前維持 **60% 火 / 42% 風** 順利進入 196°C 一爆；一爆後 **50% 火 / 50% 風** 穩推 1分45秒至 210°C 下豆。",
    "skywalker_tips": [
      "黑蜜／紅蜜殘留果膠多，一爆前後建議開啟「過濾排煙扇 (Filter)」排微煙與銀皮，排風維持 42→50% 即可。",
      "若使用「黃蜜／白蜜」或「哥斯大黎加水洗」，可將入豆溫提高 3–4°C 至 186–187°C。"
    ],
    "stages": [
      {
        "name": "低火護表悶蒸",
        "start_sec": 0,
        "end_sec": 40,
        "heat": 35,
        "vent": 20,
        "note": "保護高果膠豆表不焦斑"
      },
      {
        "name": "穩定脫水",
        "start_sec": 41,
        "end_sec": 220,
        "heat": 78,
        "vent": 25,
        "note": "平穩穿透硬豆芯"
      },
      {
        "name": "蜜糖梅納",
        "start_sec": 221,
        "end_sec": 350,
        "heat": 68,
        "vent": 35,
        "note": "平緩累積焦糖蜜甜，避免 RoR 陡降"
      },
      {
        "name": "一爆排氣",
        "start_sec": 351,
        "end_sec": 460,
        "heat": 60,
        "vent": 42,
        "note": "兼顧乾淨排氣與推力，順進 196°C 一爆"
      },
      {
        "name": "蜜處理中焙發展",
        "start_sec": 461,
        "end_sec": 550,
        "heat": 50,
        "vent": 50,
        "note": "DTR ~19%、210°C 下豆冷卻"
      }
    ],
    "knots": [
      [
        0,
        183.0
      ],
      [
        42,
        144.0
      ],
      [
        78,
        134.0
      ],
      [
        125,
        142.0
      ],
      [
        185,
        153.5
      ],
      [
        250,
        165.0
      ],
      [
        315,
        176.5
      ],
      [
        380,
        186.5
      ],
      [
        445,
        196.0
      ],
      [
        500,
        203.5
      ],
      [
        550,
        210.0
      ]
    ]
  },
  {
    "id": "panama-boquete-geisha-washed-light",
    "name": "巴拿馬 波奎特 藝伎 水洗 — 精品花香淺焙",
    "subtitle": "極致野薑花・佛手柑・白桃烏龍茶感・高透明度",
    "featured": true,
    "origin": "巴拿馬 (Panama)",
    "region_group": "中南美",
    "bean_type": "波奎特 / 巴魯火山 藝伎 Geisha 水洗",
    "process": "水洗 (Washed)",
    "density": "極硬豆 SHB (1,650–1,950m，長條纖細豆型)",
    "roast_level": "light",
    "roast_level_label": "淺焙",
    "tags": [
      "巴拿馬",
      "中南美",
      "極硬豆 SHB",
      "水洗",
      "淺焙"
    ],
    "batch_size_g": 300,
    "charge_temp": 190,
    "tp_target": {
      "t": 70,
      "bt": 139
    },
    "dry_end_target": {
      "t": 155,
      "bt": 156
    },
    "fc_start_target": {
      "t": 410,
      "bt": 197
    },
    "drop_temp": 206,
    "total_time_sec": 490,
    "dtr_target": "15% – 17% (約 1:15 – 1:25)",
    "flavor_notes": [
      "細膩野薑花、茉莉、橙花高揚香氣",
      "佛手柑、白桃與高山烏龍茶清甜韻味",
      "如絲綢般乾淨清澈的酸甜平衡"
    ],
    "roasting_logic": "巴拿馬水洗藝伎豆身修長且極高密度，目標是**「完全烘透但不焦糖化過頭」**：\n1. **精準起手（190°C）**：建議 300g 鍋量，以 84% 火 / 25% 風高效脫水，徹底消除青草生味。\n2. **高乾淨度兼顧推力**：梅納期 72% 火 / 35% 風、一爆前 **64% 火 / 42% 風**，維持乾淨熱風對流同時穩定滑進 197°C 一爆。\n3. **克制鎖香發展（DTR ~16.3%）**：一爆後以 **54% 火 / 52% 風** 輕推 1分20秒至 206°C 下豆！",
    "skywalker_tips": [
      "藝伎單價高，建議先用一般中南美水洗豆暖機一鍋、確認機器熱平衡後再下藝伎。",
      "切忌一爆後拉長超過 1分40秒（DTR > 19%），否則高雅花香會快速轉為一般烤堅果味。"
    ],
    "stages": [
      {
        "name": "短悶蒸暖身",
        "start_sec": 0,
        "end_sec": 25,
        "heat": 42,
        "vent": 20,
        "note": "纖長豆尖不燙焦"
      },
      {
        "name": "高穿透脫水",
        "start_sec": 26,
        "end_sec": 200,
        "heat": 84,
        "vent": 25,
        "note": "充足熱能穿透極硬豆芯"
      },
      {
        "name": "清透梅納",
        "start_sec": 201,
        "end_sec": 320,
        "heat": 72,
        "vent": 35,
        "note": "適度對流帶出白花與桃香"
      },
      {
        "name": "一爆細緻控溫",
        "start_sec": 321,
        "end_sec": 420,
        "heat": 64,
        "vent": 42,
        "note": "高透明度排氣且保持推力跨過 197°C 一爆"
      },
      {
        "name": "花香鎖香發展",
        "start_sec": 421,
        "end_sec": 490,
        "heat": 54,
        "vent": 52,
        "note": "DTR ~16.3%、206°C 果斷下豆急冷"
      }
    ],
    "knots": [
      [
        0,
        190.0
      ],
      [
        35,
        150.0
      ],
      [
        70,
        139.0
      ],
      [
        120,
        148.5
      ],
      [
        180,
        161.0
      ],
      [
        240,
        172.5
      ],
      [
        300,
        182.5
      ],
      [
        355,
        190.5
      ],
      [
        410,
        197.0
      ],
      [
        450,
        201.8
      ],
      [
        490,
        206.0
      ]
    ]
  },
  {
    "id": "panama-boquete-natural-light-medium",
    "name": "巴拿馬 波奎特 藝伎／卡杜艾 日曬 — 熱帶水果中淺焙",
    "subtitle": "熟芒果・百香果・草莓酒香・濃郁果蜜尾韻",
    "featured": false,
    "origin": "巴拿馬 (Panama)",
    "region_group": "中南美",
    "bean_type": "波奎特 藝伎 / 卡杜艾 日曬 (Natural)",
    "process": "日曬 (Natural)",
    "density": "極硬豆 SHB (高糖分、易上色)",
    "roast_level": "light_medium",
    "roast_level_label": "中淺焙",
    "tags": [
      "巴拿馬",
      "中南美",
      "日曬",
      "極硬豆 SHB",
      "中淺焙"
    ],
    "batch_size_g": 310,
    "charge_temp": 183,
    "tp_target": {
      "t": 76,
      "bt": 135
    },
    "dry_end_target": {
      "t": 185,
      "bt": 154
    },
    "fc_start_target": {
      "t": 435,
      "bt": 195
    },
    "drop_temp": 207,
    "total_time_sec": 525,
    "dtr_target": "16.5% – 18% (約 1:25 – 1:35)",
    "flavor_notes": [
      "奔放熟芒果、百香果、覆盆莓果香",
      "迷人蘭姆酒與玫瑰花果甜感",
      "飽滿多汁且乾淨無雜味的長尾韻"
    ],
    "roasting_logic": "巴拿馬高山日曬豆兼具高密度與豐富表層糖分，依本機實測日曬曲線校準：\n1. **183°C 溫柔入豆**：前 35 秒 36% 護尖悶蒸，避免長條藝伎豆尖焦黑。\n2. **順暢對流不斷崖**：梅納期 68% 火 / 36% 風、一爆前 **60% 火 / 44% 風** 吹散發酵雜氣同時保有進一爆動能。\n3. **1:30 果蜜發展（DTR ~17.1%）**：一爆後 **52% 火 / 52% 風** 穩推至 207°C 下豆。",
    "skywalker_tips": [
      "【本機校準】修正舊版 48%/62% 過早降火問題，60/44 → 52/52 讓日曬藝伎一爆順暢不卡溫。"
    ],
    "stages": [
      {
        "name": "低溫護尖悶蒸",
        "start_sec": 0,
        "end_sec": 35,
        "heat": 36,
        "vent": 20,
        "note": "防止日曬豆尖焦黑"
      },
      {
        "name": "溫和脫水",
        "start_sec": 36,
        "end_sec": 215,
        "heat": 80,
        "vent": 26,
        "note": "穩定脫水穿透豆芯"
      },
      {
        "name": "果香對流梅納",
        "start_sec": 216,
        "end_sec": 340,
        "heat": 68,
        "vent": 36,
        "note": "乾淨排氣讓熱帶果香純淨飽滿"
      },
      {
        "name": "一爆柔控",
        "start_sec": 341,
        "end_sec": 445,
        "heat": 60,
        "vent": 44,
        "note": "平順跨過 195°C 一爆不失速"
      },
      {
        "name": "果蜜發展",
        "start_sec": 446,
        "end_sec": 525,
        "heat": 52,
        "vent": 52,
        "note": "DTR ~17.1%、207°C 下豆冷卻"
      }
    ],
    "knots": [
      [
        0,
        183.0
      ],
      [
        40,
        144.0
      ],
      [
        76,
        135.0
      ],
      [
        125,
        143.0
      ],
      [
        185,
        154.0
      ],
      [
        245,
        165.0
      ],
      [
        310,
        176.0
      ],
      [
        375,
        186.0
      ],
      [
        435,
        195.0
      ],
      [
        480,
        201.2
      ],
      [
        525,
        207.0
      ]
    ]
  },
  {
    "id": "brazil-cerrado-medium-dark",
    "name": "巴西 喜拉朵 日曬 — 醇厚中深焙",
    "subtitle": "烤榛果・黑巧克力・極低酸・義式拿鐵首選",
    "featured": false,
    "origin": "巴西 (Brazil)",
    "region_group": "中南美",
    "bean_type": "喜拉朵 NY2 (黃波旁 / 蒙多諾沃)",
    "process": "日曬 / 去果皮日曬 (Natural / Pulped)",
    "density": "軟豆 (900–1,200m，密度較低)",
    "roast_level": "medium_dark",
    "roast_level_label": "中深焙",
    "tags": [
      "中南美",
      "日曬",
      "中深焙",
      "義式"
    ],
    "batch_size_g": 330,
    "charge_temp": 180,
    "tp_target": {
      "t": 82,
      "bt": 130
    },
    "dry_end_target": {
      "t": 200,
      "bt": 150
    },
    "fc_start_target": {
      "t": 465,
      "bt": 195
    },
    "drop_temp": 218,
    "total_time_sec": 600,
    "dtr_target": "21% – 23% (約 2:10 – 2:20)",
    "flavor_notes": [
      "濃郁烤榛果、花生糖與 70% 黑巧克力",
      "近乎無酸，甜厚滑順",
      "加牛奶拿鐵或單品美式都極具存在感"
    ],
    "roasting_logic": "巴西低海拔軟豆孔隙大、導熱快，入豆溫放低至 180°C 溫柔脫水（74% 火 / 25% 風）。\n依本機高溫熱損失特性校準：一爆前維持 58% 火 / 44% 風順過 195°C；發展期以 **48% 火 / 58% 風** 排清中深焙煙氣並穩步推至 218°C（二爆前緣），既不掉溫也不焦苦。",
    "skywalker_tips": [
      "巴西軟豆導熱快，脫水期 74% 火力已非常充沛，切勿拉太猛。",
      "212°C 後煙量增加，記得同時開啟「過濾排煙扇 (Filter)」配合 58% 排風排煙。"
    ],
    "stages": [
      {
        "name": "低溫入豆",
        "start_sec": 0,
        "end_sec": 40,
        "heat": 32,
        "vent": 20,
        "note": "保護軟豆豆表不焦黑"
      },
      {
        "name": "柔和脫水",
        "start_sec": 41,
        "end_sec": 235,
        "heat": 74,
        "vent": 25,
        "note": "溫和爬溫均勻乾燥"
      },
      {
        "name": "醇厚梅納",
        "start_sec": 236,
        "end_sec": 370,
        "heat": 65,
        "vent": 34,
        "note": "拉長梅納反應累積堅果與可可脂香氣"
      },
      {
        "name": "一爆慢烘",
        "start_sec": 371,
        "end_sec": 480,
        "heat": 58,
        "vent": 44,
        "note": "穩步進 195°C 一爆，保持排氣乾淨"
      },
      {
        "name": "深焦糖發展",
        "start_sec": 481,
        "end_sec": 600,
        "heat": 48,
        "vent": 58,
        "note": "穩定發展至 DTR ~22.5%、218°C（二爆前）下豆"
      }
    ],
    "knots": [
      [
        0,
        180.0
      ],
      [
        45,
        140.0
      ],
      [
        82,
        130.0
      ],
      [
        135,
        138.0
      ],
      [
        200,
        150.0
      ],
      [
        265,
        162.0
      ],
      [
        335,
        174.0
      ],
      [
        400,
        185.0
      ],
      [
        465,
        195.0
      ],
      [
        535,
        207.0
      ],
      [
        600,
        218.0
      ]
    ]
  },
  {
    "id": "sumatra-mandheling-dark",
    "name": "印尼 蘇門答臘 黃金曼特寧 — 經典深焙",
    "subtitle": "雪松草本・焦糖甘草回甘・極致厚實脂感",
    "featured": false,
    "origin": "印尼 (Indonesia)",
    "region_group": "亞洲",
    "bean_type": "蘇門答臘 黃金曼特寧 G1 (亞齊/林東)",
    "process": "濕刨法 (Wet-Hulled / Giling Basah)",
    "density": "厚豆壁・水分分布特殊",
    "roast_level": "dark",
    "roast_level_label": "深焙",
    "tags": [
      "亞洲",
      "深焙",
      "濕刨法",
      "低酸"
    ],
    "batch_size_g": 330,
    "charge_temp": 178,
    "tp_target": {
      "t": 85,
      "bt": 128
    },
    "dry_end_target": {
      "t": 210,
      "bt": 150
    },
    "fc_start_target": {
      "t": 480,
      "bt": 198
    },
    "drop_temp": 224,
    "total_time_sec": 640,
    "dtr_target": "23.5% – 25.5% (約 2:35 – 2:45，微入二爆)",
    "flavor_notes": [
      "濃厚雪松木質、藥草與香料氣息",
      "苦甜黑巧克力、甘草持久回甘",
      "如糖漿般厚重黏稠的 Body，零尖酸"
    ],
    "roasting_logic": "濕刨法曼特寧組織厚實，忌前段急烘造成外焦內生：\n1. **低溫慢脫水**：178°C 入豆、74% 脫水與 66% 梅納紮實烘透厚豆壁，徹底消除土腥味。\n2. **高排風不卡溫**：一爆前以 58% 火 / 48% 風排氣順過 198°C；進入深焙發展期切為 **46% 火 / 64% 風** 並開啟過濾扇抽走濃煙，同時維持穩定升溫至 224°C。\n3. **剛入二爆即下豆**：約 222–224°C 聽到細碎密集的二爆初聲時立即下豆冷卻。",
    "skywalker_tips": [
      "深焙接近二爆時煙量較大且放熱明顯，215°C 後務必開啟「過濾排煙扇 (Filter)」並隨時守在機台旁。",
      "一聽到二爆初響就按「下豆 Drop」並確認冷卻風扇 100% 運轉，避免焦苦過頭。"
    ],
    "stages": [
      {
        "name": "低溫慢蒸",
        "start_sec": 0,
        "end_sec": 45,
        "heat": 32,
        "vent": 20,
        "note": "低溫讓厚豆壁均勻吸熱"
      },
      {
        "name": "深層脫水",
        "start_sec": 46,
        "end_sec": 250,
        "heat": 74,
        "vent": 26,
        "note": "紮實脫水消除濕刨法土腥雜味"
      },
      {
        "name": "厚實梅納",
        "start_sec": 251,
        "end_sec": 385,
        "heat": 66,
        "vent": 36,
        "note": "紮實堆疊木質香料與醇厚度"
      },
      {
        "name": "一爆排煙",
        "start_sec": 386,
        "end_sec": 505,
        "heat": 58,
        "vent": 48,
        "note": "順過 198°C 一爆並開啟過濾排煙扇"
      },
      {
        "name": "二爆初響收尾",
        "start_sec": 506,
        "end_sec": 640,
        "heat": 46,
        "vent": 64,
        "note": "高排風清煙並穩推至 224°C 初入二爆立即下豆冷卻"
      }
    ],
    "knots": [
      [
        0,
        178.0
      ],
      [
        45,
        138.0
      ],
      [
        85,
        128.0
      ],
      [
        140,
        137.0
      ],
      [
        210,
        150.0
      ],
      [
        280,
        162.5
      ],
      [
        350,
        175.0
      ],
      [
        415,
        187.0
      ],
      [
        480,
        198.0
      ],
      [
        560,
        211.5
      ],
      [
        640,
        224.0
      ]
    ]
  }
];

let cachedProfiles: RoastProfile[] | null = null;

export function getAllProfiles(): RoastProfile[] {
  if (!cachedProfiles) {
    cachedProfiles = RAW_PROFILES.map(({ knots, ...rest }) => ({
      ...rest,
      curve: buildCurve(knots, rest.stages, 5),
    }));
  }
  return cachedProfiles;
}

export function getProfileById(id: string): RoastProfile | null {
  return getAllProfiles().find((p) => p.id === id) ?? null;
}
