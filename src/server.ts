// ============================================================
// Claude Code → DeepSeek Web Reverse Proxy Server
//
// claude-code CLI'ından gelen Anthropic-format API isteklerini
// dinler, DeepSeek Web Fetch Injection ile işler ve
// Anthropic SSE formatında geri döner.
//
// Endpoint: POST /v1/messages
// ============================================================

import 'dotenv/config'; // .env dosyasını en erken noktada yükle
import express, { Request, Response } from 'express';
import { LLMProvider } from './interfaces/LLMProvider';
import { DeepSeekWebProvider } from './providers/DeepSeekWebProvider';
import { AnthropicRequest } from './types';

const app = express();
const PORT = parseInt(process.env.PORT || '3099', 10);

// Sağlayıcıları Yönetimi
const defaultProvider: LLMProvider = new DeepSeekWebProvider();

// ============================================================
// Middleware
// ============================================================

app.use(express.json({ limit: '10mb' }));

// ============================================================
// Güvenlik: Yerel kimlik doğrulama
// CORS bilinçli olarak EKLENMEZ — Claude Code CLI bir tarayıcı değil,
// server-to-server HTTP yapar. ACAO header'ı olmaması, ziyaret edilen
// kötü niyetli web sayfalarının (drive-by) bu proxy'ye erişmesini engeller.
// Ek olarak, gelen istek beklenen token'ı taşımıyorsa reddedilir.
// ============================================================

const EXPECTED_TOKEN = process.env.PROXY_AUTH_TOKEN || 'deepseek-proxy';

function extractToken(req: Request): string | null {
  const auth = req.header('authorization');
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const apiKey = req.header('x-api-key');
  if (apiKey) return apiKey.trim();
  return null;
}

app.use((req: Request, res: Response, next) => {
  // /health auth'suz erişilebilir (canlılık kontrolü)
  if (req.path === '/health') return next();

  if (extractToken(req) !== EXPECTED_TOKEN) {
    return res.status(401).json({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: 'Geçersiz veya eksik kimlik. claude için ANTHROPIC_AUTH_TOKEN doğru ayarlı mı? (gerekirse PROXY_AUTH_TOKEN ile eşleştirin)',
      },
    });
  }
  next();
});

// ============================================================
// Routes
// ============================================================

/**
 * Ana mesaj endpoint'i.
 * Anthropic /v1/messages formatını taklit eder.
 */
app.post('/v1/messages', async (req: Request, res: Response) => {
  const request = req.body as AnthropicRequest;

  // Validasyon
  if (!request.messages || !Array.isArray(request.messages)) {
    return res.status(400).json({
      type: 'error',
      error: { type: 'invalid_request_error', message: '"messages" dizisi zorunludur' },
    });
  }

  // Mesaj içeriği tip kontrolü — content number/null olursa promptBuilder TypeError fırlatır
  for (const msg of request.messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'system') {
      return res.status(400).json({
        type: 'error',
        error: { type: 'invalid_request_error', message: `Geçersiz mesaj rolü: "${msg.role}". "user", "assistant" veya "system" olmalı.` },
      });
    }
    if (msg.content === null || msg.content === undefined
        || (typeof msg.content !== 'string' && !Array.isArray(msg.content))) {
      return res.status(400).json({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Mesaj "content" alanı string veya array olmalı.' },
      });
    }
  }

  // max_tokens pozitif tam sayı olmalı
  if (request.max_tokens !== undefined) {
    const mt = Number(request.max_tokens);
    if (!Number.isFinite(mt) || mt <= 0 || !Number.isInteger(mt)) {
      return res.status(400).json({
        type: 'error',
        error: { type: 'invalid_request_error', message: '"max_tokens" pozitif tam sayı olmalı.' },
      });
    }
  }

  const stream = request.stream !== false; // varsayılan: streaming

  console.log(`[Server] 📨 İstek alındı — model: ${request.model || 'deepseek'}, sağlayıcı: ${defaultProvider.name}, mesaj sayısı: ${request.messages.length}, stream: ${stream}`);
  console.log(`[Server] 🔧 Araçlar: ${request.tools?.map(t => t.name).join(', ') || 'yok'}`);

  // Client bağlantısı koparsa (Ctrl+C/ESC) akışı iptal et — hayalet istek olmasın
  const ac = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) {
      console.log('[Server] ⚠️ Client bağlantısı koptu — istek iptal ediliyor.');
      ac.abort();
    }
  });

  try {
    if (stream) {
      await handleStreamRequest(request, res, defaultProvider, ac.signal);
    } else {
      await handleNonStreamRequest(request, res, defaultProvider, ac.signal);
    }
  } catch (err: any) {
    console.error('[Server] ❌ Beklenmeyen hata:', err.message);
    if (!res.headersSent) {
      res.status(500).json({
        type: 'error',
        error: {
          type: 'api_error',
          message: `DeepSeek Proxy Hatası: ${err.message}`,
        },
      });
    }
  }
});

/**
 * Streaming yanıt — SSE (Server-Sent Events) olarak geri döner.
 */
async function handleStreamRequest(request: AnthropicRequest, res: Response, provider: LLMProvider, signal?: AbortSignal): Promise<void> {
  let headersSent = false;

  try {
    await provider.streamMessage(request, (event: any) => {
      if (!headersSent) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();
        headersSent = true;
      }
      
      const eventType = event.type;
      const data = JSON.stringify(event);
      res.write(`event: ${eventType}\ndata: ${data}\n\n`);
    }, signal);

    if (!headersSent) {
      // İçerik olmadan bittiyse (veya header gönderilmediyse)
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
    }
    
    // Client bağlantısı koptuysa sonlanmıştır
    if (!res.destroyed) {
      res.end();
      console.log(`[Server] ✅ Stream tamamlandı. (${provider.name})`);
    } else {
      console.log(`[Server] ⚠️ Client bağlantısı koptu. (${provider.name})`);
    }
    
  } catch (err: any) {
    if (!headersSent) {
      res.status(500).json({
        type: 'error',
        error: {
          type: 'api_error',
          message: `${provider.name} Hatası: ${err.message}`,
        },
      });
    } else {
      // Zaten stream başlamışsa en azından bitirelim
      res.end();
    }
  }
}

/**
 * Non-streaming yanıt — tüm içeriği biriktirip tek seferde JSON döner.
 */
async function handleNonStreamRequest(request: AnthropicRequest, res: Response, provider: LLMProvider, signal?: AbortSignal): Promise<void> {
  const chunks: string[] = [];

  try {
    await provider.streamMessage(request, (event: any) => {
      chunks.push(JSON.stringify(event));
    }, signal);
  } catch (err: any) {
    console.error(`[Server] Non-stream hatası (${provider.name}):`, err.message);
    res.status(502).json({
      type: 'error',
      error: {
        type: 'api_error',
        message: `${provider.name} Hatası: ${err.message}`,
      },
    });
    return;
  }

  // Biriken event'lerden son mesaj içeriğini çıkar
  if (chunks.length === 0) {
    res.status(502).json({
      type: 'error',
      error: { type: 'api_error', message: 'DeepSeek boş yanıt döndü.' },
    });
    return;
  }

  // Son event'lerden content'i birleştir ve döndür
  const content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }> = [];
  const events = chunks.map(c => JSON.parse(c));

  for (const event of events) {
    if (event.type === 'content_block_delta') {
      const delta = event.delta;
      if (delta.type === 'text_delta') {
        const lastBlock = content[content.length - 1];
        if (lastBlock && lastBlock.type === 'text') {
          lastBlock.text = (lastBlock.text || '') + delta.text;
        } else {
          content.push({ type: 'text', text: delta.text });
        }
      } else if (delta.type === 'input_json_delta') {
        const lastBlock = content[content.length - 1];
        if (lastBlock && lastBlock.type === 'tool_use') {
          try {
            const parsed = JSON.parse(delta.partial_json);
            lastBlock.input = { ...lastBlock.input, ...parsed };
          } catch { /* partial json parse hatası — ignore */ }
        }
      }
    } else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
      content.push({
        type: 'tool_use',
        id: event.content_block.id,
        name: event.content_block.name,
        input: {},
      });
    }
  }

  const messageStartEvent = events.find(e => e.type === 'message_start');
  const messageDeltaEvent = events.find(e => e.type === 'message_delta');

  res.json({
    id: messageStartEvent?.message?.id || 'msg_unknown',
    type: 'message',
    role: 'assistant',
    content,
    model: request.model || 'deepseek-chat',
    stop_reason: messageDeltaEvent?.delta?.stop_reason || 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: messageStartEvent?.message?.usage?.input_tokens || 0,
      output_tokens: messageDeltaEvent?.usage?.output_tokens || 0
    },
  });

  console.log('[Server] ✅ Non-stream yanıt tamamlandı.');
}

// ============================================================
// Health Check
// ============================================================

app.get('/health', async (_req: Request, res: Response) => {
  const healthy = await defaultProvider.healthCheck();
  res.json({
    status: healthy ? 'ok' : 'degraded',
    provider: defaultProvider.name,
    timestamp: new Date().toISOString(),
  });
});

// ============================================================
// Provider List (Mavi Şapka önerisi — genişletilebilirlik)
// ============================================================

app.get('/providers', (_req: Request, res: Response) => {
  res.json({
    providers: [
      {
        id: 'deepseek-web',
        name: 'DeepSeek (Web)',
        type: 'fetch_injection',
        status: 'active',
        description: 'Ücretsiz DeepSeek Web arayüzü üzerinden',
      },
      // Gelecek provider'lar buraya eklenecek:
      // { id: 'openrouter-free', name: 'OpenRouter (Free)', type: 'api', status: 'planned' },
      // { id: 'groq-free', name: 'Groq (Free Tier)', type: 'api', status: 'planned' },
      // { id: 'deepseek-official', name: 'DeepSeek (Official API)', type: 'api', status: 'planned' },
    ],
  });
});

// ============================================================
// Sunucu Başlatma
// ============================================================

async function main() {
  console.log('========================================');
  console.log('  🔌 Claude Code → DeepSeek Web Proxy');
  console.log('========================================');
  console.log('');

  try {
    // Sağlayıcıyı başlat
    await defaultProvider.initialize();
  } catch (err: any) {
    console.error(`❌ ${defaultProvider.name} başlatılamadı:`, err.message);
    console.log('');
    console.log('⚠️  Sunucu yine de başlatılıyor, ancak istekler başarısız olacak.');
  }

  // Yalnız loopback'e bind — dış ağdan erişimi tamamen kapatır
  app.listen(PORT, '127.0.0.1', () => {
    console.log('');
    console.log(`  ✅ Sunucu hazır: http://127.0.0.1:${PORT} (yalnız loopback)`);
    console.log(`  📡 Messages endpoint: POST http://127.0.0.1:${PORT}/v1/messages`);
    console.log(`  ❤️  Health check: GET http://127.0.0.1:${PORT}/health`);
    console.log('');
    console.log('  claude-code için ayar:');
    console.log(`    set ANTHROPIC_BASE_URL=http://127.0.0.1:${PORT}`);
    console.log(`    set ANTHROPIC_AUTH_TOKEN=${EXPECTED_TOKEN}`);
    console.log('');
    console.log('========================================');
  });
}

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n[Server] Kapatılıyor...');
  await defaultProvider.close();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\n[Server] Kapatılıyor...');
  await defaultProvider.close();
  process.exit(0);
});

main().catch((err) => {
  console.error('Başlatma hatası:', err);
  process.exit(1);
});
