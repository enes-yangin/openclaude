// ============================================================
// Anthropic Adapter — SSE State Machine
//
// DeepSeek'ten gelen ham SSE (Server-Sent Events) stream'ini
// harf harf / chunk chunk okuyup Anthropic formatına çevirir.
//
// Akış Modları:
//   MODE_TEXT   → normal metin akışı → content_block_delta text_delta
//   MODE_TOOL   → <tool_call> etiketi yakalandı → JSON biriktir → content_block_start/delta/stop tool_use
// ============================================================

import {
  AnthropicSSEEvent,
  AnthropicRequest,
  ParsedToolCall,
} from '../types';
import { JsonRepair } from './jsonRepair';
import { TokenizerService } from './tokenizer';
// Claude Code tool şemaları JSON Schema draft 2020-12 kullanır → Ajv2020 gerekli.
import Ajv2020 from 'ajv/dist/2020';

// DS_DEBUG açık mı? "0"/"false"/boş = kapalı (string "0" JS'te truthy olduğu için açık kontrol şart).
const DS_DEBUG_ON = process.env.DS_DEBUG === '1' || process.env.DS_DEBUG?.toLowerCase() === 'true';

const ajv = new Ajv2020({ strict: false });

/** State Machine durumları */
enum AdapterMode {
  /** Normal metin akışı */
  TEXT = 'TEXT',
  /** <tool_call> başlangıcı görüldü, JSON birikiyor */
  TOOL_ACCUMULATING = 'TOOL_ACCUMULATING',
  /** </tool_call> görüldü, tool call tamamlandı */
  TOOL_COMPLETE = 'TOOL_COMPLETE',
}



export class AnthropicAdapter {
  private static readonly TOOL_OPEN = '<tool_call>';
  private static readonly TOOL_CLOSE = '</tool_call>';
  /** Tampon/çıktı üst sınırı — aşılırsa akış güvenlik için kesilir (OOM koruması). */
  private static readonly MAX_BUFFER = 10 * 1024 * 1024; // 10 MB

  private mode: AdapterMode = AdapterMode.TEXT;

  // Akümülatörler
  private toolJsonAccumulator = '';   // tool call JSON birikimi
  private textBuffer = '';            // delta sınırları arası tampon (split etiket tespiti)
  private toolUseEmitted = false;     // en az bir tool_use üretildi mi (stop_reason için)
  private truncated = false;          // tampon limiti aşıldı mı (sonraki chunk'lar yok sayılır)
  private fullOutputText = '';        // tüm çıktı metni (token sayımı için)
  private blockIndex = 0;             // genel content block index'i
  private currentOpenBlockIndex: number | null = null;

  // State
  private messageStarted = false;
  private textBlockOpen = false;

  // İstek referansı (model adı için)
  private request: AnthropicRequest;

  // Callback
  private onEvent: (event: AnthropicSSEEvent) => void;

  // Buffer — tamamlanmamış SSE satırları için
  private lineBuffer = '';

  // Session ID
  private readonly messageId: string;

  // Input tokens
  private inputTokensCount = 0;

  // Debug — DeepSeek'in ürettiği ham metin (yalnız DS_DEBUG=1 iken biriktirilir)
  private rawModelText = '';
  // Buffer cap kontrolü için ham metin toplam uzunluğu (debug kapalıyken de izlenir)
  private rawModelLen = 0;

  constructor(request: AnthropicRequest, onEvent: (event: AnthropicSSEEvent) => void) {
    this.request = request;
    this.onEvent = onEvent;
    this.messageId = AnthropicAdapter.generateId('msg_');
  }

  /** DeepSeek'in ürettiği ham metni döndürür (yalnız DS_DEBUG=1 iken dolu olur). */
  public getRawModelText(): string {
    return this.rawModelText;
  }

  /** En az bir tool_use emitted edildi mi (debug sinyali için). */
  public getToolUseEmitted(): boolean {
    return this.toolUseEmitted;
  }

  /**
   * İstek metni hazır olduğunda (PromptBuilder sonrası) input token'larını ayarlamak için
   */
  public setInputTokens(count: number) {
    this.inputTokensCount = count;
  }

  // ============================================================
  // Public API
  // ============================================================

  /**
   * Stream başlangıcını bildir.
   * Anthropic message_start event'ini fırlatır.
   */
  start(): void {
    if (this.messageStarted) return;
    this.messageStarted = true;

    this.emit({
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        model: this.request.model || 'deepseek-chat',
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: this.inputTokensCount, output_tokens: 0 },
      },
    });
  }

  /**
   * DeepSeek'ten gelen ham bir chunk'ı işle.
   * Chunk, SSE satır(lar)ı veya ham metin olabilir.
   */
  processChunk(chunk: string): void {
    if (this.truncated) return;
    if (!this.messageStarted) this.start();

    // Chunk'ı satırlara böl ve buffer ile birleştir
    const data = this.lineBuffer + chunk;
    this.lineBuffer = '';

    const lines = data.split('\n');
    // Son satır tamamlanmamış olabilir, buffer'da tut
    this.lineBuffer = lines.pop() || '';

    // Tampon limiti: newline gelmeyen devasa akışta lineBuffer sınırsız büyümesin
    if (this.checkBufferLimit()) return;

    for (const line of lines) {
      if (this.truncated) return;
      this.processLine(line);
    }
  }

  /**
   * Tamponlardan biri MAX_BUFFER'ı aşarsa akışı güvenli şekilde sonlandırır.
   * @returns true ise limit aşıldı (çağıran erken dönmeli).
   */
  private checkBufferLimit(): boolean {
    if (this.truncated) return true;
    const MAX = AnthropicAdapter.MAX_BUFFER;
    if (this.lineBuffer.length > MAX || this.textBuffer.length > MAX
        || this.toolJsonAccumulator.length > MAX || this.rawModelLen > MAX) {
      this.truncated = true;
      this.lineBuffer = '';
      this.textBuffer = '';
      this.toolJsonAccumulator = '';
      this.error('BUFFER_LIMIT: Yanıt aşırı büyük (10MB+) veya bozuk akış — güvenlik için kesildi.');
      return true;
    }
    return false;
  }

  /**
   * Stream bittiğinde çağrılır.
   * Kalan buffer'ı temizler ve kapanış event'lerini fırlatır.
   */
  private isFinished = false;
  private finishing = false; // flush sırasında re-entrant finish/finalize'ı engeller
  // Provider birden fazla DeepSeek turunu (otomatik devam) tek mesajda birleştirebilsin diye
  // message_stop'u erteleme desteği. true iken finish() sadece tamponu boşaltır, mesajı kapatmaz.
  private deferFinalize = false;
  private pendingStopReason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' = 'end_turn';

  /** Provider, otomatik-devam turları arasında mesajı açık tutmak için çağırır. */
  setDeferFinalize(v: boolean): void {
    this.deferFinalize = v;
  }

  /** Tampondaki kalan metni/tool'u boşaltır (mesajı KAPATMAZ). */
  private flushStream(): void {
    if (!this.messageStarted) this.start();
    if (this.lineBuffer.trim()) {
      this.processLine(this.lineBuffer);
      this.lineBuffer = '';
    }
    this.drainBuffer(true);
    this.closeOpenBlock();
  }

  private emitStop(stopReason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use'): void {
    // Tool çağrısı üretildiyse stop_reason 'tool_use' olmalı (Claude Code aracı çalıştırsın)
    const finalStopReason = stopReason === 'end_turn' && this.toolUseEmitted ? 'tool_use' : stopReason;
    const finalTokenCount = TokenizerService.count(this.fullOutputText);
    this.emit({
      type: 'message_delta',
      delta: { stop_reason: finalStopReason, stop_sequence: null },
      usage: { output_tokens: finalTokenCount },
    });
    this.emit({ type: 'message_stop' });
  }

  finish(stopReason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' = 'end_turn'): void {
    if (this.isFinished || this.finishing) return;
    this.finishing = true;
    this.flushStream();
    this.finishing = false;
    // Ertelenmişse mesajı kapatma — provider finalize() çağırana kadar bekle
    if (this.deferFinalize) {
      this.pendingStopReason = stopReason;
      return;
    }
    this.isFinished = true;
    this.emitStop(stopReason);
  }

  /** Ertelenmiş mesajı kesin olarak kapatır (provider tüm turları bitirince çağırır). */
  finalize(): void {
    if (this.isFinished || this.finishing) return;
    this.finishing = true;
    this.flushStream();
    this.finishing = false;
    this.isFinished = true;
    this.emitStop(this.pendingStopReason);
  }

  /**
   * Hata durumunda çağrılır.
   */
  error(message: string): void {
    // Açık block'ları kapatmaya çalış
    this.closeOpenBlock();

    // Hata mesajını text olarak ilet (isteğe bağlı)
    this.start();

    this.currentOpenBlockIndex = this.blockIndex++;
    this.emit({
      type: 'content_block_start',
      index: this.currentOpenBlockIndex,
      content_block: { type: 'text', text: '' },
    });

    this.emit({
      type: 'content_block_delta',
      index: this.currentOpenBlockIndex,
      delta: { type: 'text_delta', text: `\n[HATA: ${message}]\n` },
    });

    this.emit({ type: 'content_block_stop', index: this.currentOpenBlockIndex });
    this.currentOpenBlockIndex = null;

    this.finish('end_turn');
  }

  // ============================================================
  // Satır İşleme (SSE Parser)
  // ============================================================

  private processLine(line: string): void {
    // Boş satır = SSE event sonu
    if (line.trim() === '') return;

    // SSE "data:" satırı
    if (line.startsWith('data: ')) {
      const payload = line.slice(6); // "data: " prefix'ini çıkar

      // "[DONE]" sinyali
      if (payload.trim() === '[DONE]') {
        this.finish('end_turn');
        return;
      }

      // JSON parse
      try {
        const parsed = JSON.parse(payload);
        this.processDeepSeekEvent(parsed);
      } catch {
        // JSON değilse ham metin olarak işle
        this.processTextDelta(payload);
      }
      return;
    }

    // Event tipi satırı (event: ...)
    if (line.startsWith('event: ')) {
      // event tipini şimdilik ignore ediyoruz, data içeriğine bakıyoruz
      return;
    }

    // ID, retry gibi diğer SSE alanları
    if (line.startsWith('id: ') || line.startsWith('retry: ')) {
      return;
    }

    // ":" ile başlayan yorum satırı (keepalive)
    if (line.startsWith(':')) {
      // Ping olarak yorumla
      this.emit({ type: 'ping' });
      return;
    }

    // Tanınmayan satır — ham metin olarak işle
    if (line.trim()) {
      this.processTextDelta(line);
    }
  }

  /**
   * DeepSeek'ten gelen JSON event'i yorumla.
   *
   * DeepSeek formatı (reverse-engineering sonrası kesinleşecek):
   *   {"type": "text", "content": "merhaba"}
   *   {"type": "thinking", "content": "..."}
   *   {"type": "finish", "finish_reason": "stop"}
   */
  private processDeepSeekEvent(event: Record<string, unknown>): void {
    // 1. DeepSeek Web Initial Response
    if (event.v && typeof event.v === 'object' && (event.v as any).response) {
      const response = (event.v as any).response;
      if (response.fragments && Array.isArray(response.fragments)) {
        for (const frag of response.fragments) {
          if (frag.type === 'RESPONSE' && frag.content) {
            this.processTextDelta(frag.content);
          }
        }
      }
      return;
    }

    // 2. DeepSeek Web APPEND command
    if (event.p === 'response/fragments/-1/content' && event.o === 'APPEND') {
      if (typeof event.v === 'string') {
        this.processTextDelta(event.v);
      }
      return;
    }

    // 3. DeepSeek Web Status FINISHED command
    if (event.p === 'response/status' && event.o === 'SET' && event.v === 'FINISHED') {
      this.finish('end_turn');
      return;
    }

    // 4. DeepSeek Web BATCH quasi_status FINISHED
    if (event.p === 'response' && event.o === 'BATCH' && Array.isArray(event.v)) {
      for (const item of event.v) {
        if (item.p === 'quasi_status' && item.v === 'FINISHED') {
          this.finish('end_turn');
          return;
        }
      }
      return;
    }

    // 5. DeepSeek Web Bare String Delta (e.g. {"v": "ım"})
    if (Object.keys(event).length === 1 && 'v' in event && typeof event.v === 'string') {
      this.processTextDelta(event.v);
      return;
    }

    // Fallback: Standart/eski API formatları
    const type = (event.type as string) || 'unknown';

    switch (type) {
      case 'text':
      case 'response':
        const textContent = (event.content || event.text || event.delta || '') as string;
        if (textContent) {
          this.processTextDelta(textContent);
        }
        break;

      case 'thinking':
      case 'reasoning':
        break;

      case 'error':
        const errorMsg = (event.message || event.content || 'Bilinmeyen DeepSeek hatası') as string;
        this.error(errorMsg);
        break;

      case 'finish':
      case 'done':
        const finishReason = (event.finish_reason as string) || 'stop';
        const mappedReason = this.mapFinishReason(finishReason);
        this.finish(mappedReason);
        break;

      default:
        const fallback = (event.content || event.text || event.delta) as string;
        if (fallback) {
          this.processTextDelta(fallback);
        }
    }
  }

  // ============================================================
  // Metin İşleme (Tool Call Algılama)
  // ============================================================

  /**
   * Gelen metin deltasını tampona ekle ve işle.
   * <tool_call> / </tool_call> etiketleri delta sınırlarına bölünmüş olsa bile
   * doğru yakalanır (streaming-safe).
   */
  private processTextDelta(delta: string): void {
    if (this.truncated) return;
    this.rawModelLen += delta.length;
    if (DS_DEBUG_ON) this.rawModelText += delta;
    this.textBuffer += delta;
    if (this.checkBufferLimit()) return;
    this.drainBuffer(false);
  }

  /**
   * Tampondaki metni state machine ile işler.
   * @param flush Stream bittiğinde true — kalan her şeyi boşaltır.
   */
  private drainBuffer(flush: boolean): void {
    while (true) {
      if (this.mode === AdapterMode.TOOL_ACCUMULATING) {
        const closeIdx = this.textBuffer.indexOf(AnthropicAdapter.TOOL_CLOSE);
        if (closeIdx === -1) {
          if (flush) {
            // Kapanış etiketi gelmeden stream bitti — eldekini tool olarak dene
            this.toolJsonAccumulator = this.textBuffer.trim();
            this.textBuffer = '';
            this.finalizeToolCall();
          }
          return;
        }
        this.toolJsonAccumulator = this.textBuffer.slice(0, closeIdx).trim();
        this.textBuffer = this.textBuffer.slice(closeIdx + AnthropicAdapter.TOOL_CLOSE.length);
        this.finalizeToolCall(); // mode -> TEXT
        continue;
      }

      // TEXT modu — <tool_call> başlangıcını ara
      const openIdx = this.textBuffer.indexOf(AnthropicAdapter.TOOL_OPEN);
      if (openIdx === -1) {
        // Etiket yok. Sonda kısmi bir "<tool_call>" öneki olabilir; onu tut.
        const keep = flush ? 0 : this.partialSuffixLen(this.textBuffer, AnthropicAdapter.TOOL_OPEN);
        const emitLen = this.textBuffer.length - keep;
        if (emitLen > 0) {
          this.emitTextDelta(this.textBuffer.slice(0, emitLen));
          this.textBuffer = this.textBuffer.slice(emitLen);
        }
        return;
      }

      // <tool_call> öncesi metni gönder, tool moduna geç
      if (openIdx > 0) this.emitTextDelta(this.textBuffer.slice(0, openIdx));
      this.textBuffer = this.textBuffer.slice(openIdx + AnthropicAdapter.TOOL_OPEN.length);
      this.toolJsonAccumulator = '';
      this.mode = AdapterMode.TOOL_ACCUMULATING;
      continue;
    }
  }

  /** buf'un sonundaki, marker'ın öneki olabilecek en uzun parçanın uzunluğu. */
  private partialSuffixLen(buf: string, marker: string): number {
    const max = Math.min(buf.length, marker.length - 1);
    for (let k = max; k > 0; k--) {
      if (marker.startsWith(buf.slice(buf.length - k))) return k;
    }
    return 0;
  }

  // ============================================================
  // Tool Call Sonuçlandırma
  // ============================================================

  /**
   * Biriken JSON'ı onar, parse et, ve Anthropic tool_use event'lerini fırlat.
   */
  private finalizeToolCall(): void {
    this.mode = AdapterMode.TOOL_COMPLETE;

    // Önce mevcut açık text block'u kapat
    if (this.textBlockOpen && this.currentOpenBlockIndex !== null) {
      this.emit({ type: 'content_block_stop', index: this.currentOpenBlockIndex });
      this.textBlockOpen = false;
      this.currentOpenBlockIndex = null;
    }

    // JSON'ı temizle ve onar
    let jsonStr = this.toolJsonAccumulator.trim();

    // Kod bloğu işaretleyicilerini temizle
    jsonStr = jsonStr.replace(/```(?:json)?\s*/g, '').replace(/```\s*/g, '');
    jsonStr = jsonStr.trim();

    // JSON repair
    const repaired = JsonRepair.repair(jsonStr);

    let toolCall: ParsedToolCall | null = null;
    let parseError: string | undefined;

    try {
      const parsed = JSON.parse(repaired);
      // Tip kapıları: name string, arguments düz obje olmalı (güvenilmez 3. parti çıktısı)
      const validName = typeof parsed.name === 'string';
      const validArgs = parsed.arguments != null
        && typeof parsed.arguments === 'object'
        && !Array.isArray(parsed.arguments);

      if (validName && validArgs && AnthropicAdapter.hasUnsafeKeys(parsed.arguments)) {
        parseError = 'Güvenlik: tool argümanlarında yasaklı anahtar (__proto__/constructor/prototype) tespit edildi, reddedildi.';
      } else if (validName && validArgs) {
        // Ajv validation
        const toolDef = this.request.tools?.find(t => t.name === parsed.name);

        if (!toolDef) {
          parseError = `Model, tanımlanmamış bir araç çağırmaya çalıştı: ${parsed.name}`;
        } else if (toolDef.input_schema) {
          // Ajv compile bazı şemalarda ($schema/$id, desteklenmeyen anahtar sözcükler)
          // hata verebilir; bu durumda doğrulamayı atlayıp tool çağrısını kabul ederiz.
          let validate: ((data: unknown) => boolean) | null = null;
          try {
            const schema = { ...(toolDef.input_schema as Record<string, unknown>) };
            delete (schema as any).$schema;
            delete (schema as any).$id;
            validate = ajv.compile(schema);
          } catch (compileErr: any) {
            console.warn(`[AnthropicAdapter] Şema derlenemedi (${parsed.name}), doğrulama atlanıyor: ${compileErr.message}`);
            validate = null;
          }

          if (validate && !validate(parsed.arguments)) {
            // Şemaya tam uymasa bile tool_call'ı REDDETME — aksi halde tool sessizce
            // çalışmaz ve kullanıcı 2. mesaj atmak zorunda kalır. K2 güvenlik kapıları
            // (proto/tip) zaten geçildi; kesin doğrulamayı Claude Code'un kendi tool'u yapar.
            console.warn(`[AnthropicAdapter] Araç argümanları şemaya tam uymuyor (${parsed.name}), yine de iletiliyor: ${ajv.errorsText((validate as any).errors)}`);
          }
          toolCall = {
            name: parsed.name,
            arguments: parsed.arguments,
          };
        } else {
          // Schema yoksa direkt kabul et
          toolCall = {
            name: parsed.name,
            arguments: parsed.arguments,
          };
        }
      } else {
        parseError = `Geçersiz tool_call: "name" string ve "arguments" düz obje olmalı. Alınan: ${repaired.slice(0, 200)}`;
      }
    } catch (e: any) {
      parseError = `JSON parse hatası: ${e.message}. Onarılmış JSON: ${repaired.slice(0, 200)}`;
    }

    if (toolCall) {
      this.toolUseEmitted = true;

      // Token sayımı için tool çıktısını da ekle
      this.fullOutputText += repaired;

      // content_block_start — tool_use
      const toolId = AnthropicAdapter.generateId('toolu_');
      this.currentOpenBlockIndex = this.blockIndex++;

      this.emit({
        type: 'content_block_start',
        index: this.currentOpenBlockIndex,
        content_block: {
          type: 'tool_use',
          id: toolId,
          name: toolCall.name,
          input: {},
        },
      });

      // input_json_delta — arguments'i stringify edip parça parça gönder
      const argsJson = JSON.stringify(toolCall.arguments);
      this.emit({
        type: 'content_block_delta',
        index: this.currentOpenBlockIndex,
        delta: {
          type: 'input_json_delta',
          partial_json: argsJson,
        },
      });

      // content_block_stop
      this.emit({
        type: 'content_block_stop',
        index: this.currentOpenBlockIndex,
      });

      this.currentOpenBlockIndex = null;
    } else {
      // Parse başarısız — otomatik reflection: hatayı text olarak gönder
      const errorMsg = `[TOOL_CALL_PARSE_ERROR] DeepSeek geçersiz JSON üretti. Hata: ${parseError}. Ham çıktı: ${this.toolJsonAccumulator.slice(0, 300)}`;
      console.error(errorMsg);

      // Hatayı text block olarak gönder ki kullanıcı görsün
      this.currentOpenBlockIndex = this.blockIndex++;

      this.emit({
        type: 'content_block_start',
        index: this.currentOpenBlockIndex,
        content_block: { type: 'text', text: '' },
      });

      this.emit({
        type: 'content_block_delta',
        index: this.currentOpenBlockIndex,
        delta: {
          type: 'text_delta',
          text: `\n❌ DeepSeek tool call formatı hatalı. Hata detayı: ${parseError}\n`,
        },
      });

      this.emit({
        type: 'content_block_stop',
        index: this.currentOpenBlockIndex,
      });
      this.currentOpenBlockIndex = null;

      // Reflection loop — buraya tekrar deneme mekanizması eklenebilir
    }

    // Temizlik
    this.toolJsonAccumulator = '';
    this.mode = AdapterMode.TEXT;
  }

  // ============================================================
  // Yardımcılar
  // ============================================================

  private emitTextDelta(text: string): void {
    if (!text) return;

    // Text block henüz açık değilse aç
    if (!this.textBlockOpen) {
      this.currentOpenBlockIndex = this.blockIndex++;
      this.emit({
        type: 'content_block_start',
        index: this.currentOpenBlockIndex,
        content_block: { type: 'text', text: '' },
      });
      this.textBlockOpen = true;
    }

    this.emit({
      type: 'content_block_delta',
      index: this.currentOpenBlockIndex!,
      delta: { type: 'text_delta', text },
    });

    this.fullOutputText += text;
  }

  private closeOpenBlock(): void {
    if (this.currentOpenBlockIndex !== null) {
      this.emit({
        type: 'content_block_stop',
        index: this.currentOpenBlockIndex,
      });
      this.currentOpenBlockIndex = null;
      this.textBlockOpen = false;
    }
  }

  private emit(event: AnthropicSSEEvent): void {
    try {
      this.onEvent(event);
    } catch (err) {
      console.error('AnthropicAdapter: Event callback hatası:', err);
    }
  }

  /** Prototype-pollution koruması: tehlikeli anahtarları (recursive) arar. */
  private static hasUnsafeKeys(obj: unknown, depth = 0): boolean {
    if (depth > 100 || obj === null || typeof obj !== 'object') return false;
    const FORBIDDEN = ['__proto__', 'constructor', 'prototype'];
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      if (FORBIDDEN.includes(key)) return true;
      const val = (obj as Record<string, unknown>)[key];
      if (val && typeof val === 'object' && AnthropicAdapter.hasUnsafeKeys(val, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  private mapFinishReason(reason: string): 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' {
    switch (reason) {
      case 'stop':
      case 'end_turn':
      case 'complete':
        return 'end_turn';
      case 'length':
      case 'max_tokens':
        return 'max_tokens';
      case 'stop_sequence':
        return 'stop_sequence';
      case 'tool_calls':
      case 'function_call':
        return 'tool_use';
      default:
        return 'end_turn';
    }
  }

  static generateId(prefix: string): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let id = '';
    for (let i = 0; i < 24; i++) {
      id += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `${prefix}${id}`;
  }
}
