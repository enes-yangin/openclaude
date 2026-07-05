// ============================================================
// DeepSeek Endpoint Discovery Script
//
// chat.deepseek.com'a (mevcut chrome-session ile) girer,
// arayüz üzerinden tek bir kısa mesaj gönderir ve DeepSeek'in
// kendi frontend'inin yaptığı GERÇEK ağ isteklerini yakalar:
//   - gerçek endpoint + method
//   - TÜM request header'ları (Authorization Bearer dahil)
//   - request body şeması (chat_session_id, parent_message_id...)
//   - response / SSE formatı
//
// Çıktı: discovery-output.json
//
// ⚠️  ÖNEMLİ:
//   1. Çalıştırmadan önce sunucuyu (npm run dev) KAPAT — aynı
//      chrome-session'ı iki Playwright örneği açamaz.
//   2. discovery-output.json gizli token içerir; .gitignore'da.
//
// Çalıştırma:  npm run discover
// ============================================================

import { chromium } from 'playwright-extra';
import stealth from 'puppeteer-extra-plugin-stealth';
import path from 'path';
import fs from 'fs';

chromium.use(stealth());

const sessionPath = path.join(process.cwd(), 'chrome-session');
const OUT_PATH = path.join(process.cwd(), 'discovery-output.json');

// İlgilendiğimiz API yolları — DeepSeek'in tüm chat akışını yakala
const isInteresting = (url: string): boolean =>
  url.includes('/api/v0/chat') || url.includes('completion') || url.includes('chat_session');

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  postData: string | null;
}

interface CapturedResponse {
  url: string;
  status: number;
  headers: Record<string, string>;
  bodyPreview: string;
}

async function main(): Promise<void> {
  const captured: { requests: CapturedRequest[]; responses: CapturedResponse[] } = {
    requests: [],
    responses: [],
  };

  console.log('[discover] Tarayıcı başlatılıyor (mevcut oturumla)...');
  const context = await chromium.launchPersistentContext(sessionPath, {
    headless: false,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  const page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();

  // --- İstek yakalama ---
  page.on('request', async (req) => {
    const url = req.url();
    if (!isInteresting(url)) return;
    try {
      captured.requests.push({
        url,
        method: req.method(),
        headers: await req.allHeaders(),
        postData: req.postData(),
      });
      console.log(`[discover] ➡️  ${req.method()} ${url}`);
    } catch {
      /* header alınamadı, atla */
    }
  });

  // --- Yanıt yakalama ---
  page.on('response', async (res) => {
    const url = res.url();
    if (!isInteresting(url)) return;
    let bodyPreview = '';
    try {
      const text = await res.text();
      bodyPreview = text.slice(0, 6000); // SSE formatını görmeye yetecek kadar
    } catch (e: any) {
      bodyPreview = `[body okunamadı: ${e?.message || e}]`;
    }
    try {
      captured.responses.push({
        url,
        status: res.status(),
        headers: await res.allHeaders(),
        bodyPreview,
      });
      console.log(`[discover] ⬅️  ${res.status()} ${url}`);
    } catch {
      /* atla */
    }
  });

  console.log('[discover] chat.deepseek.com açılıyor...');
  await page.goto('https://chat.deepseek.com/', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });

  console.log('');
  console.log('[discover] ⏳ Giriş yapmanız gerekiyorsa ŞİMDİ yapın (20 sn bekleniyor)...');
  await page.waitForTimeout(20000);

  // --- Mesaj kutusunu bul ve kısa bir mesaj gönder ---
  const selectors = ['#chat-input', 'textarea', 'div[contenteditable="true"]'];
  let sent = false;

  for (const sel of selectors) {
    const el = page.locator(sel).first();
    try {
      if ((await el.count()) > 0) {
        await el.click({ timeout: 5000 });
        await page.keyboard.type('merhaba');
        await page.waitForTimeout(500);
        await page.keyboard.press('Enter');
        sent = true;
        console.log(`[discover] ✅ '${sel}' ile 'merhaba' gönderildi.`);
        break;
      }
    } catch {
      /* sonraki selector'ı dene */
    }
  }

  if (!sent) {
    console.log('');
    console.log('[discover] ⚠️  Mesaj kutusu otomatik bulunamadı.');
    console.log('[discover]     Lütfen açık pencereden MANUEL olarak kısa bir mesaj yazıp Enter\'a basın.');
  }

  console.log('[discover] ⏳ Yanıt + SSE akışı yakalanıyor (25 sn)...');
  await page.waitForTimeout(25000);

  fs.writeFileSync(OUT_PATH, JSON.stringify(captured, null, 2), 'utf-8');

  console.log('');
  console.log('========================================');
  console.log(`[discover] ✅ Çıktı yazıldı: ${OUT_PATH}`);
  console.log(`[discover]    ${captured.requests.length} istek, ${captured.responses.length} yanıt yakalandı.`);
  console.log('[discover] ⚠️  Bu dosya Authorization token içerir — paylaşma!');
  console.log('========================================');

  await context.close();
}

main().catch((err) => {
  console.error('[discover] ❌ Hata:', err);
  process.exit(1);
});
