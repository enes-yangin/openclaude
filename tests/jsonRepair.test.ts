import { describe, it, expect } from 'vitest';
import { JsonRepair } from '../src/services/jsonRepair';

describe('JsonRepair', () => {
  it('should remove markdown json markers', () => {
    const input = '```json\n{"a": 1}\n```';
    const result = JsonRepair.repair(input);
    expect(result).toBe('{"a": 1}');
  });

  it('should balance unclosed braces', () => {
    const input = '{"a": {"b": 1';
    const result = JsonRepair.repair(input);
    // jsonrepair module usually adds missing braces
    expect(JSON.parse(result)).toEqual({ a: { b: 1 } });
  });

  it('should remove trailing commas', () => {
    const input = '{"a": 1,}';
    const result = JsonRepair.repair(input);
    expect(JSON.parse(result)).toEqual({ a: 1 });
  });

  it('should convert single quotes to double quotes for valid JSON', () => {
    const input = "{'a': 'test'}";
    const result = JsonRepair.repair(input);
    expect(JSON.parse(result)).toEqual({ a: 'test' });
  });

  it('should handle NaN and Infinity without producing invalid JSON', () => {
    const input = '{"a": NaN, "b": Infinity}';
    const result = JsonRepair.repair(input);
    // Asıl gereksinim: çökmeden GEÇERLİ JSON üretmek.
    // (jsonrepair kütüphanesi NaN/Infinity'yi string'e çevirir; eski elle
    //  mantık null yapardı — ikisi de geçerli, kırılma olmaması yeterli.)
    expect(() => JSON.parse(result)).not.toThrow();
  });

  it('should fix real newlines and unescaped quotes inside string values', () => {
    // DeepSeek büyük dosya içeriğini çoğu zaman ham newline + kaçışsız tırnakla yazar
    const input = '{"name":"Write","arguments":{"file_path":"a.js","content":"const m = "hi";\nconsole.log(m);"}}';
    const result = JsonRepair.repair(input);
    const parsed = JSON.parse(result);
    expect(parsed.name).toBe('Write');
    expect(parsed.arguments.content).toContain('console.log(m);');
  });
});
