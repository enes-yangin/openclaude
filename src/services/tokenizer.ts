import { countTokens } from '@anthropic-ai/tokenizer';

export class TokenizerService {
  /**
   * Metnin Anthropic formatındaki yaklaşık token sayısını döndürür.
   */
  /** Gerçek tokenizer eşiği — üstünde kaba tahmin kullan (event-loop bloklamasını önler). */
  private static readonly TOKENIZER_THRESHOLD = 100_000;

  static count(text: string): number {
    if (!text) return 0;
    // Çok büyük metinlerde senkron tokenizer event-loop'u dondurur;
    // eşik üstünde doğrudan kaba tahmine geç.
    if (text.length > TokenizerService.TOKENIZER_THRESHOLD) {
      return Math.ceil(text.length / 4);
    }
    try {
      return countTokens(text);
    } catch (e) {
      console.warn('[Tokenizer] Token sayımı başarısız oldu, kaba tahmin yapılıyor.', e);
      return Math.ceil(text.length / 4);
    }
  }
}
