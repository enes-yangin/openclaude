import { describe, it, expect } from 'vitest';
import { PromptBuilder } from '../src/services/promptBuilder';
import { TokenizerService } from '../src/services/tokenizer';
import { AnthropicRequest } from '../src/types';

// ============================================================
// Tur 2 Hardening Testleri — Y5, O3, O5
// ============================================================

describe('PromptBuilder — savunmacı içerik (Y5)', () => {
  const baseReq = (content: any): AnthropicRequest => ({
    model: 'deepseek',
    messages: [{ role: 'user', content }],
  });

  it('content string ise normal çalışır', () => {
    const req = baseReq('merhaba');
    expect(() => PromptBuilder.build(req)).not.toThrow();
    const { prompt } = PromptBuilder.build(req);
    expect(prompt).toContain('merhaba');
  });

  it('content array ise normal çalışır', () => {
    const req = baseReq([{ type: 'text', text: 'merhaba' }]);
    expect(() => PromptBuilder.build(req)).not.toThrow();
    const { prompt } = PromptBuilder.build(req);
    expect(prompt).toContain('merhaba');
  });

  it('content number ise TypeError atmaz, güvenli serialize eder', () => {
    const req = baseReq(42 as any);
    expect(() => PromptBuilder.build(req)).not.toThrow();
    const { prompt } = PromptBuilder.build(req);
    expect(prompt).toContain('42');
  });

  it('content null ise TypeError atmaz', () => {
    const req = baseReq(null as any);
    expect(() => PromptBuilder.build(req)).not.toThrow();
  });

  it('system obje ise TypeError atmaz, JSON serialize eder', () => {
    const req: any = {
      model: 'deepseek',
      messages: [{ role: 'user', content: 'test' }],
      system: { type: 'object' } as any,
    };
    expect(() => PromptBuilder.build(req)).not.toThrow();
    const { systemPrompt } = PromptBuilder.build(req);
    expect(typeof systemPrompt).toBe('string');
  });
});

describe('TokenizerService — uzunluk eşiği (O5)', () => {
  it('kısa metin gerçek tokenizer kullanır ve throw etmez', () => {
    expect(() => TokenizerService.count('merhaba dünya')).not.toThrow();
    expect(TokenizerService.count('merhaba dünya')).toBeGreaterThan(0);
  });

  it('100k+ karakter metinde hızlı kaba tahmin döner (event-loop koruması)', () => {
    const huge = 'a'.repeat(120_000);
    const start = Date.now();
    const result = TokenizerService.count(huge);
    const elapsed = Date.now() - start;
    // Kaba tahmin < 10ms olmalı (gerçek tokenizer çok daha yavaş)
    expect(elapsed).toBeLessThan(50);
    expect(result).toBe(Math.ceil(huge.length / 4));
  });

  it('boş string 0 döner', () => {
    expect(TokenizerService.count('')).toBe(0);
  });
});
