// ============================================================
// PoW Solver — DeepSeek "DeepSeekHashV1"
//
// DeepSeek /api/v0/chat/completion her istekte bir Proof-of-Work
// (x-ds-pow-response) ister. Çözüm, DeepSeek'in kendi WASM modülü
// (pow/sha3_wasm_bg*.wasm) ile yapılır — algoritma reimplemente
// EDİLMEZ, orijinal wasm çağrılır.
//
// - getWasmBase64(): wasm'ı base64 olarak verir (tarayıcıya enjekte için).
// - solvePowNode(): Node tarafında doğrulama/test için PoW çözer.
//
// WASM yoksa: `npm run discover:wasm` ile indirilir.
// ============================================================

import fs from 'fs';
import path from 'path';

// __dirname: ts-node'da src/services, derlenmiş dist/services → her ikisinde de ../../ proje kökü
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const POW_DIR = path.join(PROJECT_ROOT, 'pow');

let cachedPath: string | null = null;
let cachedB64: string | null = null;

/** pow/ içindeki .wasm dosyasının yolunu bulur. */
export function getWasmPath(): string {
  if (cachedPath) return cachedPath;
  if (!fs.existsSync(POW_DIR)) {
    throw new Error('POW_WASM_YOK: pow/ klasörü yok. `npm run discover:wasm` çalıştırın.');
  }
  const file = fs.readdirSync(POW_DIR).find((f) => f.endsWith('.wasm'));
  if (!file) {
    throw new Error('POW_WASM_YOK: pow/ içinde .wasm bulunamadı. `npm run discover:wasm` çalıştırın.');
  }
  cachedPath = path.join(POW_DIR, file);
  return cachedPath;
}

/** WASM'ı base64 string olarak döndürür (page.evaluate'e enjekte için). */
export function getWasmBase64(): string {
  if (cachedB64) return cachedB64;
  cachedB64 = fs.readFileSync(getWasmPath()).toString('base64');
  return cachedB64;
}

export interface PowChallenge {
  algorithm: string;
  challenge: string;
  salt: string;
  difficulty: number;
  expire_at: number;
  signature: string;
  target_path: string;
}

let nodeWasm: any = null;
function loadNodeWasm(): any {
  if (nodeWasm) return nodeWasm;
  const buf = fs.readFileSync(getWasmPath());
  const mod = new WebAssembly.Module(buf);
  const inst = new WebAssembly.Instance(mod, {});
  nodeWasm = inst.exports;
  return nodeWasm;
}

/**
 * Node tarafında PoW çözer (doğrulama/test amaçlı).
 * Çalışma zamanında asıl çözüm tarayıcı içinde yapılır.
 */
export function solvePowNode(challenge: string, salt: string, expire_at: number, difficulty: number): number {
  const w = loadNodeWasm();
  const enc = new TextEncoder();
  let vlen = 0;
  const passStr = (s: string): number => {
    const b = enc.encode(s);
    const ptr = (w.__wbindgen_export_0(b.length, 1) as number) >>> 0;
    new Uint8Array(w.memory.buffer).set(b, ptr);
    vlen = b.length;
    return ptr;
  };
  const retptr = w.__wbindgen_add_to_stack_pointer(-16) as number;
  const p0 = passStr(challenge); const l0 = vlen;
  const p1 = passStr(`${salt}_${expire_at}_`); const l1 = vlen;
  w.wasm_solve(retptr, p0, l0, p1, l1, difficulty);
  const dv = new DataView(w.memory.buffer);
  const tag = dv.getInt32(retptr, true);
  const val = dv.getFloat64(retptr + 8, true);
  w.__wbindgen_add_to_stack_pointer(16);
  if (tag === 0) throw new Error('POW_COZULEMEDI: wasm_solve null döndü.');
  return val;
}

/** Çözülmüş PoW'u base64 x-ds-pow-response header'ına çevirir. */
export function buildPowHeaderNode(c: PowChallenge): string {
  const answer = solvePowNode(c.challenge, c.salt, c.expire_at, c.difficulty);
  const payload = {
    algorithm: c.algorithm,
    challenge: c.challenge,
    salt: c.salt,
    answer,
    signature: c.signature,
    target_path: c.target_path,
  };
  return Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64');
}
