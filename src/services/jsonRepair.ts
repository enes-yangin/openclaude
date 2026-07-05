// ============================================================
// JSON Repair Katmanı
// DeepSeek'ten gelen bozuk JSON'ları onarır.
// jsonrepair kütüphanesi yoksa, kendi iç onarım mantığımızı kullanır.
// ============================================================

declare module 'jsonrepair' {
  export function jsonrepair(input: string): string;
}

// Bilinen JSON hatalarını onarmak için regex/manuel yama seti
// jsonrepair kütüphanesi opsiyoneldir — yoksa fallback çalışır.

// jsonrepair kütüphanesini senkron yükle (cache'li). Yoksa null.
let _libRepair: ((s: string) => string) | null | undefined;
function libraryRepair(input: string): string | null {
  if (_libRepair === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      _libRepair = require('jsonrepair').jsonrepair;
    } catch {
      _libRepair = null;
    }
  }
  if (!_libRepair) return null;
  try {
    return _libRepair(input);
  } catch {
    return null;
  }
}

export class JsonRepair {
  private static readonly TOOL_CALL_REGEX = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
  /** Elle (O(n^2)) onarım heuristikleri için azami girdi boyutu — üstünde atlanır. */
  private static readonly MAX_REPAIR_INPUT = 2 * 1024 * 1024; // 2 MB

  /**
   * Bozuk bir JSON string'ini onarmayı dener.
   * Strateji sırası: bracket dengeleme → trailing comma → unicode → quote fix
   */
  static repair(jsonStr: string): string {
    let repaired = jsonStr.trim();

    // 1. Kod bloğu işaretleyicilerini temizle (```json ... ```)
    repaired = repaired.replace(/```(?:json)?\s*([\s\S]*?)```/g, '$1');
    repaired = repaired.trim();

    // 1b. Önce sağlam jsonrepair kütüphanesini dene. String içi gerçek
    //     newline'lar ve kaçışsız tırnaklar (büyük dosya içerikleri) gibi
    //     elle onarımın çözemediği durumları doğru şekilde halleder.
    const lib = libraryRepair(repaired);
    if (lib !== null && JsonRepair.isValidJson(lib)) {
      return lib;
    }

    // 1c. Çok büyük girdide O(n^2) elle heuristikleri ATLA (CPU/RAM DoS koruması).
    //     Kütüphane çözemediyse ham hâlini döndür; üst katman parse hatası olarak yönetir.
    if (repaired.length > JsonRepair.MAX_REPAIR_INPUT) {
      return repaired;
    }

    // 2. Baştaki/sondaki gereksiz karakterleri temizle
    if (!repaired.startsWith('{') && !repaired.startsWith('[')) {
      const firstBrace = Math.min(
        repaired.indexOf('{') === -1 ? Infinity : repaired.indexOf('{'),
        repaired.indexOf('[') === -1 ? Infinity : repaired.indexOf('[')
      );
      if (firstBrace !== Infinity) {
        repaired = repaired.slice(firstBrace);
      }
    }
    if (!repaired.endsWith('}') && !repaired.endsWith(']')) {
      const lastBrace = Math.max(
        repaired.lastIndexOf('}'),
        repaired.lastIndexOf(']')
      );
      if (lastBrace !== -1) {
        repaired = repaired.slice(0, lastBrace + 1);
      }
    }

    // 3. Trailing comma temizliği (,] ve ,})
    repaired = repaired.replace(/,(\s*[}\]])/g, '$1');

    // 4. Eksik tırnak kapatma (basit sezgisel)
    repaired = JsonRepair.fixUnclosedQuotes(repaired);

    // 5. Bracket dengeleme
    repaired = JsonRepair.balanceBrackets(repaired);

    // 6. Tek tırnak → çift tırnak (yaygın DeepSeek hatası)
    if (!JsonRepair.isValidJson(repaired)) {
      repaired = JsonRepair.singleToDoubleQuotes(repaired);
    }

    // 7. NaN, Infinity, undefined → null
    repaired = repaired.replace(/:\s*(NaN|Infinity|-Infinity|undefined)(?=\s*[,}\]])/g, ': null');

    // 8. Yorum satırlarını temizle (// ...)
    repaired = repaired.replace(/\/\/.*$/gm, '');

    return repaired;
  }

  /**
   * Bir metin içindeki tüm tool_call bloklarını bul ve parse et.
   * Her birini ayrı ayrı onarır.
   */
  static extractToolCalls(text: string): Array<{ name: string; arguments: Record<string, unknown> }> {
    const results: Array<{ name: string; arguments: Record<string, unknown> }> = [];

    // <tool_call> etiketlerini ara
    const toolCallMatches = text.matchAll(JsonRepair.TOOL_CALL_REGEX);
    for (const match of toolCallMatches) {
      const jsonStr = match[1];
      if (jsonStr) {
        const repaired = JsonRepair.repair(jsonStr);
        try {
          const parsed = JSON.parse(repaired);
          if (parsed.name && parsed.arguments) {
            results.push({
              name: parsed.name,
              arguments: parsed.arguments,
            });
          }
        } catch {
          // Bu blok onarılamadı, atla
          continue;
        }
      }
    }

    // Alternatif format: ```tool_code ... ``` (DeepSeek bazen böyle yapar)
    const altMatches = text.matchAll(/```(?:tool_code|json)?\s*(\{[\s\S]*?\})\s*```/g);
    for (const match of altMatches) {
      const jsonStr = match[1];
      if (jsonStr) {
        const repaired = JsonRepair.repair(jsonStr);
        try {
          const parsed = JSON.parse(repaired);
          if (parsed.name && parsed.arguments) {
            results.push({
              name: parsed.name,
              arguments: parsed.arguments,
            });
          }
        } catch {
          continue;
        }
      }
    }

    return results;
  }

  /**
   * Ham JSON içinde sadece `name` ve `arguments` alanları olan düz JSON objesi ara.
   */
  static tryParseDirectToolCall(text: string): { name: string; arguments: Record<string, unknown> } | null {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const repaired = JsonRepair.repair(trimmed);
      try {
        const parsed = JSON.parse(repaired);
        if (parsed.name && typeof parsed.name === 'string' && parsed.arguments && typeof parsed.arguments === 'object') {
          return {
            name: parsed.name,
            arguments: parsed.arguments,
          };
        }
      } catch {
        // parse edilemedi
      }
    }
    return null;
  }

  // ============================================================
  // Özel Yardımcılar
  // ============================================================

  private static isValidJson(str: string): boolean {
    try {
      JSON.parse(str);
      return true;
    } catch {
      return false;
    }
  }

  private static balanceBrackets(str: string): string {
    let depth = 0;
    let inString = false;
    let escape = false;

    for (const ch of str) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{' || ch === '[') depth++;
      if (ch === '}' || ch === ']') depth--;
    }

    // Açık kalan bracket'leri kapat
    let result = str;
    while (depth > 0) {
      // Son açılan bracket tipini tahmin et
      const lastOpen = Math.max(result.lastIndexOf('{'), result.lastIndexOf('['));
      if (lastOpen === -1) break;
      result += result[lastOpen] === '{' ? '}' : ']';
      depth--;
    }
    // Fazla kapanan bracket'leri sil
    while (depth < 0) {
      const lastClose = Math.max(result.lastIndexOf('}'), result.lastIndexOf(']'));
      if (lastClose === -1) break;
      result = result.slice(0, lastClose) + result.slice(lastClose + 1);
      depth++;
    }

    return result;
  }

  private static fixUnclosedQuotes(str: string): string {
    // Değer içindeki eksik kapanış tırnaklarını yakala
    // Örn: "key": "value → "key": "value"
    // Bu basit bir sezgiseldir — karmaşık durumlarda jsonrepair kullanılmalı
    let inString = false;
    let escape = false;
    let result = '';

    for (const ch of str) {
      if (escape) { escape = false; result += ch; continue; }
      if (ch === '\\') { escape = true; result += ch; continue; }
      if (ch === '"') { inString = !inString; }
      if (!inString && (ch === '\n' || ch === '\r')) continue; // satır sonlarını temizle
      result += ch;
    }

    // String içinde kaldıysak kapat
    if (inString) result += '"';

    return result;
  }

  private static singleToDoubleQuotes(str: string): string {
    // Sadece JSON anahtar/değerlerinde tek tırnak → çift tırnak
    // (string içindeki tırnakları bozmamak için dikkatli)
    let inDouble = false;
    let inSingle = false;
    let escape = false;
    let result = '';

    for (const ch of str) {
      if (escape) { escape = false; result += ch; continue; }
      if (ch === '\\') { escape = true; result += ch; continue; }
      if (ch === '"' && !inSingle) { inDouble = !inDouble; result += ch; continue; }
      if (ch === "'" && !inDouble) {
        // Tek tırnak içindeysek çift tırnağa çevir (escape'leyerek)
        if (inSingle) {
          result += '"';
          inSingle = false;
        } else {
          inSingle = true;
          result += '"';
        }
        continue;
      }
      result += ch;
    }

    return result;
  }
}

/**
 * npm'den jsonrepair yüklenmişse kullan, yoksa kendi onarımımızı kullan.
 */
export async function tryRepairWithLibrary(jsonStr: string): Promise<string> {
  try {
    const { jsonrepair } = await import('jsonrepair');
    return jsonrepair(jsonStr);
  } catch {
    // jsonrepair yüklü değil, kendi repair'imizi kullan
    return JsonRepair.repair(jsonStr);
  }
}
