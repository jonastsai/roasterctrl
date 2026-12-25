export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  ROASTER_HUB: DurableObjectNamespace;
  EDGE_GATE_SECRET: string;
  BRIDGE_TOKEN: string;
  APP_ID?: string;
  DEFAULT_TIMEZONE?: string;
}

export interface RoastSample {
  t: number;
  bt: number;
  et: number;
  ror: number;
  heat: number;
  vent: number;
}

export interface RoastEvent {
  t: number;
  bt: number;
  label: string;
  auto?: boolean;
  saved_roast_id?: number;
  inventory_deducted?: {
    bean_id: number;
    bean_name: string;
    deducted_g: number;
    remaining_g: number;
    depleted: boolean;
  };
}

export interface BatchMeta {
  title: string;
  green_bean_id: number | null;
  bean_country: string;
  bean_process: string;
  bean_farm: string;
  bean_name: string;
  roast_level: string;
  green_weight_g: number;
  roasted_weight_g: number;
  notes: string;
}

export interface GhostCurve {
  source: "preset" | "history";
  id: string;
  name: string;
  subtitle: string;
  roast_level_label: string;
  charge_temp: number;
  fc_start_target?: { t: number; bt: number } | null;
  drop_temp: number;
  dtr_target: string;
  stages: Array<{
    name: string;
    start_sec: number;
    end_sec: number;
    heat: number;
    vent: number;
    note: string;
  }>;
  curve: Array<{
    t: number;
    bt: number;
    ror: number;
    heat: number;
    vent: number;
  }>;
}
