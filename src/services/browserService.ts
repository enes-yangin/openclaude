// ============================================================
// Browser Service — Playwright + Fetch Injection
//
// DeepSeek Web arayüzüne Playwright ile bağlanır,
// tarayıcı içi `fetch` enjeksiyonu ile DeepSeek'in iç API'sine
// istek atar ve SSE stream'ini Node.js'e aktarır.
//
// Hata yönetimi: Oturum düşmesi, CAPTCHA, Cloudflare durumları
// net mesajlarla kullanıcıya bildirilir.
// ============================================================

import { chromium } from 'playwright-extra';
import type { BrowserContext, Page } from 'playwright';
import stealth from 'puppeteer-extra-plugin-stealth';
import path from 'path';
import { getWasmBase64 } from './powSolver';

chromium.use(stealth());

export class BrowserService {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  // __dirname: ts-node'da src/services, derlenmiş dist/services → her ikisinde de ../../ proje kökü
  private readonly sessionPath = path.join(path.resolve(__dirname, '..', '..'), 'chrome-session');
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private consecutiveErrors = 0;
  private readonly MAX_CONSECUTIVE_ERRORS = 3;
  /** Kuyrukta bekleyebilecek azami istek — sınırsız büyüyüp RAM şişmesini önler. */
  private static readonly MAX_QUEUE = 20;
  /**
   * İstekler arası asgari aralık (ms). 429/ban + bot-imzasını azaltır.
   * DS_MIN_INTERVAL_MS=0 ile devre dışı bırakılabilir.
   */
  private static readonly DEFAULT_MIN_INTERVAL_MS = 800;
  private lastRequestAt = 0;
  private authToken: string = '';
  private chunkCallbacks: Record<string, (chunk: string) => void> = {};
  private isStreaming = false;
  private requestQueue: Array<() => void> = [];

  /**
   * Tarayıcıyı başlat ve DeepSeek'e bağlan.
   * headless: false — kullanıcı manuel giriş yapabilir.
   */
  async initialize(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._initialize().catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  private async _initialize(): Promise<void> {
    if (this.initialized) {
      const isHealthy = await this.healthCheck();
      if (isHealthy) return;
      await this.close().catch(() => {});
    }

    console.log('[BrowserService] Tarayıcı başlatılıyor...');

    try {
      this.context = await chromium.launchPersistentContext(this.sessionPath, {
        headless: false,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-blink-features=AutomationControlled',
        ]
      });

      this.page = this.context.pages().length > 0
        ? this.context.pages()[0]
        : await this.context.newPage();

      // Intercept requests to capture the Authorization token
      this.page.on('request', (request) => {
        const headers = request.headers();
        if (headers['authorization'] && headers['authorization'].startsWith('Bearer ')) {
          this.authToken = headers['authorization'];
        }
      });

      // Recovery: kullanıcı pencereyi kapatır / Chromium çökerse durumu sıfırla
      // ki bir sonraki istek temiz bir şekilde yeniden başlatma (re-init) tetiklesin.
      const onDead = () => {
        this.initialized = false;
        this.page = null;
        this.context = null;
        this.initPromise = null;
        console.warn('[BrowserService] ⚠️ Tarayıcı/sayfa kapandı — sonraki istekte yeniden başlatılacak.');
      };
      this.page.on('close', onDead);
      this.context.on('close', onDead);

      console.log('[BrowserService] chat.deepseek.com adresine gidiliyor...');
      await this.page.goto('https://chat.deepseek.com/', {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });

      this.initialized = true;

      // Register the global bridge ONCE
      await this.page.exposeFunction('__deepseek_bridge', (chunk: string, reqId: string) => {
        try {
          const cb = this.chunkCallbacks[reqId];
          if (cb) cb(chunk);
        } catch (err) {
          console.error('[BrowserService] Chunk callback hatası:', err);
        }
      });

      console.log('[BrowserService] ✅ Tarayıcı hazır.');
      console.log('[BrowserService] 💡 Gerekiyorsa DeepSeek hesabınıza giriş yapın. Tarayıcı penceresi açık kalmalı.');
    } catch (err: any) {
      console.error('[BrowserService] ❌ Tarayıcı başlatılamadı:', err.message);
      throw new Error(`TARAYICI_BASLATMA_HATASI: ${err.message}`);
    }
  }

  /**
   * Sağlık kontrolü — oturum hala geçerli mi?
   */
  async healthCheck(): Promise<boolean> {
    if (!this.page || !this.context) {
      return false;
    }

    try {
      // Sayfanın hala açık olup olmadığını kontrol et
      const content = await this.page.evaluate(() => document.body.innerText);
      if (content.includes('cf-browser-verification') || content.includes('Just a moment...')) {
        return false;
      }
      return true;
    } catch {
      this.initialized = false;
      return false;
    }
  }

  /**
   * DeepSeek iç API'sine tarayıcı içinden fetch isteği atar
   * ve SSE stream'ini chunk chunk Node.js'e aktarır.
   *
   * @param endpoint DeepSeek API endpoint'i (örn: /api/v0/chat/completions)
   * @param body İstek gövdesi
   * @param onChunk Her SSE chunk'ı için callback
   */
  async streamDeepSeek(
    params: { prompt: string; thinking_enabled: boolean; search_enabled: boolean },
    onChunk: (chunk: string) => void,
    signal?: AbortSignal
  ): Promise<void> {
    if (this.isStreaming) {
      if (this.requestQueue.length >= BrowserService.MAX_QUEUE) {
        throw new Error(
          `KUYRUK_DOLU: Aynı anda çok fazla bekleyen istek var (>${BrowserService.MAX_QUEUE}). ` +
          'Lütfen biraz bekleyip tekrar deneyin.'
        );
      }
      await new Promise<void>((resolve) => {
        this.requestQueue.push(resolve);
      });
    }
    this.isStreaming = true;

    const reqId = Date.now().toString() + Math.random().toString();
    this.chunkCallbacks[reqId] = onChunk;
    const wasmB64 = getWasmBase64();

    // Client zaten koptuysa hiç başlama (mutex finally'de serbest kalır)
    let onAbort: (() => void) | null = null;

    try {
      if (signal?.aborted) {
        throw new Error('CLIENT_ABORTED: İstek başlamadan iptal edildi.');
      }

      // RECOVERY: YALNIZCA sayfa gerçekten yoksa (pencere kapatıldı/çöktü) yeniden başlat.
      // Sayfa AÇIKKEN asla close() etme — kullanıcı o pencerede giriş yapıyor veya
      // Cloudflare doğrulaması çözülüyor olabilir; kapatmak aç/kapa döngüsü yaratır.
      if (!this.page) {
        console.warn('[BrowserService] Tarayıcı kapalı — yeniden başlatılıyor...');
        await this.initialize();
      }
      if (!this.page) {
        throw new Error('OTURUM_YOK: Tarayıcı başlatılamadı. Playwright/Chromium kurulumunu kontrol edin.');
      }

      // Sayfa var ama sağlıksız (Cloudflare duvarı vb.) → KAPATMA, kullanıcıya bildir.
      if (!(await this.healthCheck())) {
        throw new Error(
          'OTURUM_KAPANDI: DeepSeek doğrulama/Cloudflare ekranı bekliyor. ' +
          'Açık tarayıcı penceresinden doğrulamayı geçin. (Pencereyi KAPATMAYIN.)'
        );
      }

      const currentToken = this.authToken;
      if (!currentToken) {
        throw new Error(
          'TOKEN_YOK: DeepSeek Authorization token henüz yakalanamadı. ' +
          'Açık tarayıcı penceresinden DeepSeek hesabınıza giriş yapın, birkaç saniye sonra tekrar deneyin. (Pencereyi KAPATMAYIN.)'
        );
      }

      // THROTTLE + JITTER: bot-imzasını azalt ve 429/ban riskini düşür.
      const minInterval = process.env.DS_MIN_INTERVAL_MS !== undefined
        ? parseInt(process.env.DS_MIN_INTERVAL_MS, 10)
        : BrowserService.DEFAULT_MIN_INTERVAL_MS;
      if (minInterval > 0) {
        const elapsed = Date.now() - this.lastRequestAt;
        const jitter = Math.floor(Math.random() * 400);
        const wait = minInterval + jitter - elapsed;
        if (wait > 0) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, wait);
            signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('CLIENT_ABORTED')); }, { once: true });
          });
        }
      }
      this.lastRequestAt = Date.now();

      // İPTAL: client koparsa tarayıcı içindeki fetch'i (reqId'e kayıtlı controller) abort et.
      if (signal) {
        const page = this.page;
        onAbort = () => {
          page.evaluate((id: string) => {
            (window as any).__ds_controllers?.[id]?.abort(new Error('CLIENT_ABORTED'));
          }, reqId).catch(() => { /* sayfa kapanmış olabilir */ });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      await this.page.evaluate(
        async ({ reqId, token, wasmB64, prompt, thinking_enabled, search_enabled }: {
          reqId: string;
          token: string;
          wasmB64: string;
          prompt: string;
          thinking_enabled: boolean;
          search_enabled: boolean;
        }) => {
          const bridge = (chunk: string) => (window as any).__deepseek_bridge(chunk, reqId);
          const origin = 'https://chat.deepseek.com';

          // DeepSeek frontend'inin eklediği zorunlu istemci header'ları
          const baseHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
            'Accept': '*/*',
            'Authorization': token,
            'x-app-version': '2.0.0',
            'x-client-version': '2.0.0',
            'x-client-platform': 'web',
            'x-client-locale': 'en',
            'x-client-bundle-id': 'com.deepseek.chat',
          };

          const controller = new AbortController();
          // İptal için controller'ı reqId ile window'a kaydet (Node tarafı buradan abort eder)
          (window as any).__ds_controllers = (window as any).__ds_controllers || {};
          (window as any).__ds_controllers[reqId] = controller;
          let timeoutId = setTimeout(() => controller.abort(new Error('TIMEOUT_NO_CHUNK')), 120000);
          // Mutlak deadline: "her 119sn'de 1 byte" ile sonsuz hang'ı önler (resetTimeout'tan bağımsız)
          const hardTimeoutId = setTimeout(() => controller.abort(new Error('TIMEOUT_HARD_DEADLINE')), 600000);
          const resetTimeout = () => {
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => controller.abort(new Error('TIMEOUT_NO_CHUNK')), 120000);
          };
          const checkResp = (r: Response, label: string) => {
            if (r.status === 401 || r.status === 403) throw new Error('OTURUM_KAPANDI: DeepSeek oturumu sona erdi veya Captcha gerekiyor.');
            if (r.status === 429) throw new Error('RATE_LIMIT: DeepSeek çok fazla istek aldı. Lütfen birkaç dakika bekleyin.');
            if (!r.ok) throw new Error(`HTTP_HATASI (${label}): DeepSeek ${r.status} ${r.statusText} döndü.`);
          };

          try {
            // 1) Her istek için YENİ bir chat session oluştur (bağlam izolasyonu).
            //    Claude Code zaten tüm konuşma geçmişini her istekte gönderdiği için
            //    DeepSeek oturumu bağlamsız olmalı. Oturumu tekrar kullanmak, DeepSeek'in
            //    kendi sunucu-taraflı geçmişini de katarak eski isteklerin yeni isteğe
            //    sızmasına (context bleed) yol açar.
            const sRes = await fetch(`${origin}/api/v0/chat_session/create`, {
              method: 'POST', headers: baseHeaders, body: '{}',
              credentials: 'include', signal: controller.signal,
            });
            checkResp(sRes, 'session');
            const sJson = await sRes.json();
            const sessionId = sJson?.data?.biz_data?.chat_session?.id;
            if (!sessionId) throw new Error('SESSION_YOK: chat_session_id alınamadı.');

            // 2) PoW challenge al
            const pRes = await fetch(`${origin}/api/v0/chat/create_pow_challenge`, {
              method: 'POST', headers: baseHeaders,
              body: JSON.stringify({ target_path: '/api/v0/chat/completion' }),
              credentials: 'include', signal: controller.signal,
            });
            checkResp(pRes, 'pow');
            const pJson = await pRes.json();
            const ch = pJson?.data?.biz_data?.challenge;
            if (!ch) throw new Error('POW_YOK: challenge alınamadı.');

            // Alan doğrulaması — undefined alan wasm'a "undefined_undefined_" gidip çöp PoW üretir
            const missingFields = ['challenge','salt','expire_at','difficulty','algorithm','signature']
              .filter(f => ch[f] === undefined || ch[f] === null);
            if (missingFields.length > 0) {
              throw new Error(`POW_SEMA_HATASI: DeepSeek PoW yanıtı beklenen alanları içermiyor (${missingFields.join(', ')}). DeepSeek API şeması değişmiş olabilir — \`npm run discover\` ile şemayı güncelleyin.`);
            }

            // 3) PoW'u DeepSeek'in kendi wasm'ı ile çöz (bir kez yükle, cache'le)
            let w: any = (window as any).__ds_pow_wasm;
            if (!w) {
              const bytes = Uint8Array.from(atob(wasmB64), (c) => c.charCodeAt(0));
              const { instance } = await WebAssembly.instantiate(bytes, {});
              w = instance.exports;
              (window as any).__ds_pow_wasm = w;
            }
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
            const p0 = passStr(ch.challenge); const l0 = vlen;
            const p1 = passStr(`${ch.salt}_${ch.expire_at}_`); const l1 = vlen;
            w.wasm_solve(retptr, p0, l0, p1, l1, ch.difficulty);
            const dv = new DataView(w.memory.buffer);
            const tag = dv.getInt32(retptr, true);
            const answer = dv.getFloat64(retptr + 8, true);
            w.__wbindgen_add_to_stack_pointer(16);
            if (tag === 0) throw new Error('POW_COZULEMEDI: wasm_solve null döndü.');

            const powHeader = btoa(JSON.stringify({
              algorithm: ch.algorithm, challenge: ch.challenge, salt: ch.salt,
              answer, signature: ch.signature, target_path: ch.target_path,
            }));

            // 4) Completion — SSE stream
            const cRes = await fetch(`${origin}/api/v0/chat/completion`, {
              method: 'POST',
              headers: { ...baseHeaders, 'x-ds-pow-response': powHeader },
              body: JSON.stringify({
                chat_session_id: sessionId,
                parent_message_id: null,
                model_type: 'default',
                prompt,
                ref_file_ids: [],
                thinking_enabled,
                search_enabled,
                action: null,
                preempt: false,
              }),
              credentials: 'include',
              signal: controller.signal,
            });
            checkResp(cRes, 'completion');
            if (!cRes.body) throw new Error('SSE_STREAM_YOK: completion yanıt gövdesi boş.');

            const reader = cRes.body.getReader();
            const decoder = new TextDecoder('utf-8');
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                clearTimeout(timeoutId);
                clearTimeout(hardTimeoutId);
                const tail = decoder.decode();
                if (tail) await bridge(tail);
                await bridge('\ndata: [DONE]\n\n');
                break;
              }
              const text = decoder.decode(value, { stream: true });
              if (text) { resetTimeout(); await bridge(text); }
            }

            // Sohbet listesini temiz tutmak için oturumu sil (best-effort — başarısızlık önemsiz)
            try {
              await fetch(`${origin}/api/v0/chat_session/delete`, {
                method: 'POST', headers: baseHeaders,
                body: JSON.stringify({ chat_session_id: sessionId }),
                credentials: 'include',
              });
            } catch { /* önemsiz */ }
          } finally {
            clearTimeout(timeoutId);
            clearTimeout(hardTimeoutId);
            delete (window as any).__ds_controllers[reqId];
          }
        },
        { reqId, token: currentToken, wasmB64, prompt: params.prompt, thinking_enabled: params.thinking_enabled, search_enabled: params.search_enabled }
      );

      // Başarılı olursa hataları sıfırla
      this.consecutiveErrors = 0;
    } catch (err: any) {
      this.consecutiveErrors++;
      let baseMsg = '';
      if (this.consecutiveErrors >= this.MAX_CONSECUTIVE_ERRORS) {
        // NOT: Burada close() ÇAĞIRMIYORUZ. Art arda hataların en yaygın sebebi
        // "henüz giriş yapılmadı" (TOKEN_YOK) — tarayıcıyı kapatmak kullanıcının
        // giriş yapmasını imkansızlaştırır ve aç/kapa döngüsü yaratır.
        // Gerçek çökme/kapanma zaten page/context 'close' event'i ile ele alınıyor.
        baseMsg = 'UYARI: Art arda hata — açık tarayıcı penceresinden giriş yapıp doğrulamayı geçtiğinizden emin olun.';
      }

      throw new Error(`FETCH_INJECTION_HATASI: ${err.message}. ${baseMsg}`);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      delete this.chunkCallbacks[reqId];
      // Mutex'i devret
      const next = this.requestQueue.shift();
      if (next) {
        next(); // isStreaming 'true' kalır, mutex doğrudan bekleyen işleme geçer.
      } else {
        this.isStreaming = false;
      }
    }
  }

  /**
   * Playwright'ı düzgünce kapat.
   */
  async close(): Promise<void> {
    if (this.context) {
      await this.context.close();
      this.context = null;
      this.page = null;
      this.initPromise = null;
      this.initialized = false;
      console.log('[BrowserService] Tarayıcı kapatıldı.');
    }
  }

  /**
   * Sayfanın mevcut URL'ini döndür (debug için).
   */
  async getCurrentUrl(): Promise<string> {
    if (!this.page) return 'sayfa yok';
    try {
      return this.page.url();
    } catch {
      return 'sayfa erişilemez';
    }
  }
}

export const browserService = new BrowserService();
