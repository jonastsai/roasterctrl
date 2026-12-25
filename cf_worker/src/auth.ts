import type { Env } from "./types";

const enc = new TextEncoder();

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  if (ba.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ba.byteLength; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export interface EdgeUser {
  email: string;
  role: string;
  name: string;
}

export async function verifyEdgeGate(request: Request, env: Env): Promise<boolean> {
  const expected = (env.EDGE_GATE_SECRET || "").trim();
  if (!expected) return false;
  const provided = (request.headers.get("X-Meetate-Edge-Secret") || "").trim();
  return timingSafeEqualStr(provided, expected);
}

export async function authenticateBrowserUser(request: Request, env: Env): Promise<EdgeUser | null> {
  if (!(await verifyEdgeGate(request, env))) return null;
  const email = (request.headers.get("X-Meetate-User-Email") || "").trim().toLowerCase();
  if (!email) return null;
  const role = (request.headers.get("X-Meetate-User-Role") || "member").trim();
  let name = "";
  try {
    name = decodeURIComponent(request.headers.get("X-Meetate-User-Name") || "");
  } catch {
    name = "";
  }
  return { email, role, name };
}

export async function authenticateBridge(request: Request, env: Env): Promise<boolean> {
  if (!(await verifyEdgeGate(request, env))) return false;
  const expected = (env.BRIDGE_TOKEN || "").trim();
  if (!expected) return false;
  const auth = (request.headers.get("Authorization") || "").trim();
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return timingSafeEqualStr(token, expected);
}
