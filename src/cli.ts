#!/usr/bin/env node

import path from 'path';
import fs from 'fs';
import { spawn, spawnSync } from 'child_process';

async function main() {
  console.log('========================================');
  console.log('   OpenClaude - Başlatıcı              ');
  console.log('========================================');

  // 1. .env Kopyala (Proxy'nin kendi dizininde)
  const proxyDir = path.resolve(__dirname, '..');
  const envPath = path.resolve(proxyDir, '.env');
  const envExamplePath = path.resolve(proxyDir, '.env.example');
  
  if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
    console.log('[CLI] .env dosyası bulunamadı. Otomatik oluşturuluyor...');
    fs.copyFileSync(envExamplePath, envPath);
  }

  // Ortam değişkenlerini proxy'nin kendi .env dosyasından yükle
  require('dotenv').config({ path: envPath, override: true });

  // 2. WASM Kontrolü
  const wasmPath = path.resolve(__dirname, '..', 'pow', 'sha3_wasm_bg.wasm');
  if (!fs.existsSync(wasmPath)) {
    console.log('[CLI] PoW WASM dosyası eksik. İlk kurulum için indiriliyor...');
    console.log('⚠️  Lütfen açılacak tarayıcıda DeepSeek hesabınıza giriş yapın!');
    
    const isWindows = process.platform === 'win32';
    const npmCmd = isWindows ? 'npm.cmd' : 'npm';
    
    console.log('\n--- WASM İndirme Süreci ---');
    const result = spawnSync(npmCmd, ['run', 'discover:wasm'], { 
      stdio: 'inherit',
      cwd: proxyDir,
      shell: true
    });
    console.log('---------------------------\n');
    
    if (result.error || result.status !== 0) {
      console.error('[CLI] ❌ WASM indirme başarısız oldu. "npm run discover:wasm" komutunu manuel çalıştırın.');
      process.exit(1);
    }
    console.log('[CLI] ✅ WASM başarıyla indirildi!');
  }

  // 3. Sunucuyu Başlat (Aynı süreçte)
  process.stdout.write('[CLI] Proxy sunucusu başlatılıyor...\n');
  process.stdout.write('[CLI] Proxy logları "proxy.log" dosyasına yönlendirildi (Claude ekranı bozulmasın diye).\n');

  // Proxy'nin loglarını dosyaya yönlendir (Claude'un arayüzünü bozmaması için)
  const util = require('util');
  const logStream = fs.createWriteStream(path.resolve(proxyDir, 'proxy.log'), { flags: 'w' });
  
  console.log = (...args) => logStream.write(util.format(...args) + '\n');
  console.error = (...args) => logStream.write('[ERROR] ' + util.format(...args) + '\n');
  console.warn = (...args) => logStream.write('[WARN] ' + util.format(...args) + '\n');
  console.info = console.log;
  console.debug = console.log;

  require('./server');

  // Sunucunun ayağa kalkması ve Playwright'ın initial işlemleri yapabilmesi için biraz süre verelim
  await new Promise(resolve => setTimeout(resolve, 2000));

  // 4. Claude Code'u Başlat
  const port = process.env.PORT || '3099';
  const token = process.env.PROXY_AUTH_TOKEN || 'deepseek-proxy';

  console.log('\n[CLI] Claude Code başlatılıyor...\n');

  // Orijinal argümanları claude'a ilet (örn: npm run claude -- /path)
  const args = process.argv.slice(2);

  const claudeProcess = spawn('claude', args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_AUTH_TOKEN: token
    },
    shell: true
  });

  claudeProcess.on('exit', (code) => {
    process.stdout.write(`\n[CLI] Claude Code kapatıldı (Kod: ${code}). Sistem temizleniyor...\n`);
    // server.ts'deki graceful shutdown'ı tetiklemek için kendi kendimize SIGINT atıyoruz
    process.kill(process.pid, 'SIGINT');
  });

  claudeProcess.on('error', (err) => {
    process.stderr.write(`\n[CLI] ❌ Claude başlatılamadı: ${err.message}\n`);
    process.stderr.write('[CLI] Sisteminizde "claude" yüklü olduğundan emin olun. (npm install -g @anthropic-ai/claude-code)\n');
    process.kill(process.pid, 'SIGINT');
  });
}

main().catch(err => {
  process.stderr.write(`[CLI] Beklenmeyen hata: ${err}\n`);
  process.exit(1);
});
