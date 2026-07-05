// ============================================================
// DeepSeek PoW WASM Discovery
//
// chat.deepseek.com'un Proof-of-Work çözücüsü olan WASM modülünü
// (genelde sha3_wasm_bg.wasm) bulur, indirir ve export'larını listeler.
//
// Çıktı:
//   - pow/sha3_wasm_bg.wasm   (indirilen modül)
//   - pow/wasm-exports.json   (export listesi + URL)
//
// ⚠️  Önce sunucuyu (npm run dev) KAPAT.
// Çalıştırma:  npm run discover:wasm
// ============================================================

import { chromium } from 'playwright-extra';
import stealth from 'puppeteer-extra-plugin-stealth';
import path from 'path';
import fs from 'fs';

chromium.use(stealth());

const sessionPath = path.join(process.cwd(), 'chrome-session');
const POW_DIR = path.join(process.cwd(), 'pow');

async function main(): Promise<void> {
  if (!fs.existsSync(POW_DIR)) fs.mkdirSync(POW_DIR, { recursive: true });

  const wasmUrls = new Set<string>();

  console.log('[wasm-discover] Tarayıcı başlatılıyor...');
  const context = await chromium.launchPersistentContext(sessionPath, {
    headless: false,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  const page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();

  // Tüm .wasm isteklerini yakala
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('.wasm')) {
      wasmUrls.add(url);
      console.log(`[wasm-discover] 🧩 WASM isteği: ${url}`);
    }
  });

  console.log('[wasm-discover] chat.deepseek.com açılıyor...');
  await page.goto('https://chat.deepseek.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });

  console.log('[wasm-discover] ⏳ Giriş gerekiyorsa yapın (15 sn)...');
  await page.waitForTimeout(15000);

  // PoW wasm'ı genelde ilk mesaj gönderilince (create_pow_challenge) yüklenir.
  // Tetiklemek için kısa bir mesaj gönder.
  const selectors = ['#chat-input', 'textarea', 'div[contenteditable="true"]'];
  for (const sel of selectors) {
    const el = page.locator(sel).first();
    try {
      if ((await el.count()) > 0) {
        await el.click({ timeout: 5000 });
        await page.keyboard.type('test');
        await page.waitForTimeout(300);
        await page.keyboard.press('Enter');
        console.log(`[wasm-discover] ✅ '${sel}' ile mesaj gönderildi (wasm tetikleniyor).`);
        break;
      }
    } catch { /* sonraki */ }
  }

  console.log('[wasm-discover] ⏳ WASM yüklemesi bekleniyor (10 sn)...');
  await page.waitForTimeout(10000);

  if (wasmUrls.size === 0) {
    console.log('[wasm-discover] ⚠️  Hiç .wasm isteği yakalanmadı.');
    console.log('[wasm-discover]     Sayfa zaten yüklüyse wasm cache\'ten gelmiş olabilir — sayfayı yenileyip tekrar deneyin (Ctrl+Shift+R).');
  }

  const report: Array<{ url: string; file?: string; bytes?: number; exports?: any }> = [];

  for (const url of wasmUrls) {
    try {
      // WASM'ı sayfa içinden indir (same-origin + çerezler otomatik)
      const b64: string = await page.evaluate(async (u) => {
        const res = await fetch(u);
        const buf = await res.arrayBuffer();
        let binary = '';
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
      }, url);

      const buf = Buffer.from(b64, 'base64');
      const fileName = url.split('/').pop()?.split('?')[0] || 'module.wasm';
      const filePath = path.join(POW_DIR, fileName);
      fs.writeFileSync(filePath, buf);

      // Export'ları listele
      let exportsInfo: any = null;
      try {
        const mod = await WebAssembly.compile(buf);
        exportsInfo = WebAssembly.Module.exports(mod);
      } catch (e: any) {
        exportsInfo = `[derlenemedi: ${e?.message || e}]`;
      }

      console.log(`\n[wasm-discover] ✅ ${fileName} (${buf.length} byte) → pow/`);
      console.log('[wasm-discover]    Exports:', JSON.stringify(exportsInfo));

      report.push({ url, file: filePath, bytes: buf.length, exports: exportsInfo });
    } catch (e: any) {
      console.log(`[wasm-discover] ❌ İndirilemedi: ${url} — ${e?.message || e}`);
      report.push({ url });
    }
  }

  fs.writeFileSync(path.join(POW_DIR, 'wasm-exports.json'), JSON.stringify(report, null, 2), 'utf-8');

  console.log('\n========================================');
  console.log(`[wasm-discover] ✅ ${wasmUrls.size} wasm bulundu. Çıktı: pow/`);
  console.log('========================================');

  await context.close();
}

main().catch((err) => {
  console.error('[wasm-discover] ❌ Hata:', err);
  process.exit(1);
});
