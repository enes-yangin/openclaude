import { LLMProvider } from '../interfaces/LLMProvider';
import { AnthropicRequest } from '../types';
import { browserService } from '../services/browserService';
import { AnthropicAdapter } from '../services/anthropicAdapter';
import { PromptBuilder } from '../services/promptBuilder';
import { TokenizerService } from '../services/tokenizer';

// DS_DEBUG açık mı? "0"/"false"/boş = kapalı (string "0" JS'te truthy olduğu için açık kontrol şart).
const DS_DEBUG_ON = process.env.DS_DEBUG === '1' || process.env.DS_DEBUG?.toLowerCase() === 'true';

// Otomatik-devam: model hiç <tool_call> üretmezse proxy tek seferlik bir "probe" turu
// çalıştırır (kullanıcının 2. mesaj atmasını otomatikleştirir). DS_AUTO_CONTINUE=0 ile kapatılır.
const AUTO_CONTINUE = process.env.DS_AUTO_CONTINUE !== '0';

const CONTINUE_NUDGE = `

---
[SİSTEM UYARISI]: Yukarıdaki görev için henüz hiç <tool_call> çalıştırmadın. Yapılması gereken dosya oluşturma / komut çalıştırma / düzenleme işlemleri varsa, HİÇBİR AÇIKLAMA YAPMADAN şimdi gerekli <tool_call> bloklarını üret. Eğer gerçekten yapılacak hiçbir işlem KALMADIYSA (her şey bitti) sadece "GOREV_TAMAM" yaz.
Assistant:`;

export class DeepSeekWebProvider implements LLMProvider {
  public readonly id = 'deepseek-web';
  public readonly name = 'DeepSeek (Web)';
  public readonly type = 'fetch_injection';

  public async initialize(): Promise<void> {
    await browserService.initialize();
  }

  private dumpDebug(adapter: AnthropicAdapter | undefined, note: string): void {
    if (!adapter) return;
    // Hafif sinyal — her zaman (DS_DEBUG olmadan da) logla
    const toolUseEmitted = adapter.getToolUseEmitted();
    console.log(`[DeepSeekWebProvider] 🔎 [${note}] tool_use üretildi: ${toolUseEmitted}`);

    // Tam ham döküm yalnız DS_DEBUG=1 ile (bellek/IO maliyetini önlemek için)
    if (!DS_DEBUG_ON) return;
    try {
      const raw = adapter.getRawModelText();
      console.log(`[DeepSeekWebProvider] 🔎 Ham çıktı uzunluğu: ${raw.length} karakter`);
      const fs = require('fs');
      fs.writeFileSync('debug-last-response.txt', raw, 'utf-8');
      console.log('[DeepSeekWebProvider] 🔎 debug-last-response.txt yazıldı.');
    } catch { /* yoksay */ }
  }

  /** Tek bir DeepSeek completion turu çalıştırır (session→pow→completion stream). */
  private async runTurn(prompt: string, onChunk: (chunk: string) => void, signal?: AbortSignal): Promise<void> {
    await browserService.streamDeepSeek(
      { prompt, thinking_enabled: false, search_enabled: false },
      (chunk: string) => {
        try {
          onChunk(chunk);
        } catch (adapterErr: any) {
          console.error('[DeepSeekWebProvider] Adapter chunk hatası:', adapterErr.message);
        }
      },
      signal
    );
  }

  public async streamMessage(request: AnthropicRequest, onEvent: (event: any) => void, signal?: AbortSignal): Promise<void> {
    let adapter: AnthropicAdapter | undefined;

    try {
      // Adapter'ı oluştur (DeepSeek formatından Anthropic formatına çeviren state machine)
      adapter = new AnthropicAdapter(request, (event) => {
        onEvent(event);
      });

      // Prompt'u hazırla. DeepSeek Web'in ayrı "system" alanı yok;
      // system prompt'u (tool talimatları dahil) ana prompt'un başına ekliyoruz.
      const { prompt, systemPrompt } = PromptBuilder.build(request);
      const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;

      console.log(`[DeepSeekWebProvider] 📝 Prompt uzunluğu: ${fullPrompt.length} karakter`);

      const inputTokens = TokenizerService.count(fullPrompt);
      adapter.setInputTokens(inputTokens);

      // Birden fazla DeepSeek turunu tek Anthropic mesajında birleştirebilmek için
      // mesajı erken kapatma (finalize'ı provider kontrol eder).
      adapter.setDeferFinalize(true);

      // 1. TUR — normal completion (adapter'a canlı akıt)
      await this.runTurn(fullPrompt, (chunk) => adapter!.processChunk(chunk), signal);

      // OTOMATİK-DEVAM: hiç tool üretilmediyse ve araçlar mevcutsa tek seferlik probe turu.
      // Probe tool üretirse adapter'a eklenir; üretmezse (GOREV_TAMAM/metin) atılır → sızıntı yok.
      if (AUTO_CONTINUE && (request.tools?.length ?? 0) > 0 && !adapter.getToolUseEmitted()) {
        try {
          let probeRaw = '';
          await this.runTurn(fullPrompt + CONTINUE_NUDGE, (chunk) => { probeRaw += chunk; }, signal);

          // Split marker'lara dayanıklı tespit: atılabilir bir adapter'a besleyip
          // gerçekten tool üretip üretmediğine bak (basit string araması bölünmede kaçırır).
          const probe = new AnthropicAdapter(request, () => { /* eventleri yut */ });
          probe.processChunk(probeRaw);
          probe.finish();

          if (probe.getToolUseEmitted()) {
            console.log('[DeepSeekWebProvider] 🔁 Otomatik-devam: probe tool üretti, ekleniyor.');
            adapter.processChunk(probeRaw); // gerçek adapter tool bloklarını üretir (indeksler devam eder)
          }
          // Aksi halde (GOREV_TAMAM / sadece metin) probe atılır → kullanıcıya sızıntı yok.
        } catch (probeErr: any) {
          console.warn('[DeepSeekWebProvider] Otomatik-devam probe hatası (yoksayıldı):', probeErr.message);
        }
      }

      // Mesajı kesin olarak kapat
      adapter.finalize();

      // DEBUG: DeepSeek'in ürettiği ham metni dök (tool simülasyonu teşhisi için)
      this.dumpDebug(adapter, 'OK');
    } catch (err: any) {
      console.error('[DeepSeekWebProvider] Stream hatası:', err.message);

      // Hata durumunda da o ana kadarki ham çıktıyı dök
      this.dumpDebug(adapter, 'HATA: ' + err.message);

      // Bu tür bir hata en dışarı (server.ts) fırlatılmalı ki HTTP 500 dönülebilsin.
      throw err;
    }
  }

  public async healthCheck(): Promise<boolean> {
    return await browserService.healthCheck();
  }

  public async close(): Promise<void> {
    await browserService.close();
  }
}
