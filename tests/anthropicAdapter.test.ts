import { describe, it, expect, vi } from 'vitest';
import { AnthropicAdapter } from '../src/services/anthropicAdapter';
import { AnthropicRequest } from '../src/types';

describe('AnthropicAdapter - Tool Validation', () => {
  it('should PASS THROUGH schema-nonconforming args (Claude Code validates strictly, proxy must not silently drop)', () => {
    const mockRequest: AnthropicRequest = {
      model: 'deepseek',
      messages: [{ role: 'user', content: 'test' }],
      tools: [
        {
          name: 'bash',
          description: 'Runs bash command',
          input_schema: {
            type: 'object',
            properties: {
              command: { type: 'string' },
              restart: { type: 'boolean' }
            },
            required: ['command']
          }
        }
      ]
    };

    const emittedEvents: any[] = [];
    const adapter = new AnthropicAdapter(mockRequest, (event) => {
      emittedEvents.push(event);
    });

    adapter.start();

    // Simüle edilen bozuk bir DeepSeek tool_call üretimi
    // "command" bekliyor ama model "cmd" göndermiş (invalid)
    const badToolCall = `<tool_call>\n{"name": "bash", "arguments": {"cmd": "rm -rf ./"}}\n</tool_call>`;
    
    // Chunk parça parça gelsin
    adapter.processChunk('data: {"v": "' + badToolCall.replace(/\n/g, '\\n').replace(/"/g, '\\"') + '"}\n\n');
    
    adapter.finish();

    // YENİ DAVRANIŞ: şemaya tam uymasa da tool_use İLETİLMELİ (sessizce düşürülmemeli).
    // Aksi halde tool çalışmaz ve kullanıcı 2. mesaj atmak zorunda kalır.
    const toolUseBlocks = emittedEvents.filter(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
    expect(toolUseBlocks.length).toBe(1);
    expect(toolUseBlocks[0].content_block.name).toBe('bash');
  });

  it('should allow valid tool arguments', () => {
    const mockRequest: AnthropicRequest = {
      model: 'deepseek',
      messages: [{ role: 'user', content: 'test' }],
      tools: [
        {
          name: 'bash',
          description: 'Runs bash command',
          input_schema: {
            type: 'object',
            properties: {
              command: { type: 'string' },
            },
            required: ['command']
          }
        }
      ]
    };

    const emittedEvents: any[] = [];
    const adapter = new AnthropicAdapter(mockRequest, (event) => {
      emittedEvents.push(event);
    });

    adapter.start();

    // Doğru şema
    const goodToolCall = `<tool_call>\n{"name": "bash", "arguments": {"command": "ls -la"}}\n</tool_call>`;
    adapter.processChunk('data: {"v": "' + goodToolCall.replace(/\n/g, '\\n').replace(/"/g, '\\"') + '"}\n\n');
    
    adapter.finish();

    // tool_use emit EDİLMİŞ olmalı
    const toolUseBlocks = emittedEvents.filter(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
    expect(toolUseBlocks.length).toBe(1);
  });

  it('should detect <tool_call> even when split across multiple chunks', () => {
    const mockRequest: AnthropicRequest = {
      model: 'deepseek',
      messages: [{ role: 'user', content: 'test' }],
      tools: [
        {
          name: 'bash',
          description: 'Runs bash command',
          input_schema: {
            type: 'object',
            properties: { command: { type: 'string' } },
            required: ['command'],
          },
        },
      ],
    };

    const emittedEvents: any[] = [];
    const adapter = new AnthropicAdapter(mockRequest, (event) => emittedEvents.push(event));
    adapter.start();

    // Etiket ve JSON kasıtlı olarak harf harf, delta sınırlarına bölünerek gelir
    const full = `<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call>`;
    for (const ch of full) {
      adapter.processChunk(`data: {"v": "${ch.replace(/\n/g, '\\n').replace(/"/g, '\\"')}"}\n\n`);
    }
    adapter.finish();

    // Bölünmüş gelmesine rağmen tool_use üretilmeli
    const toolUseBlocks = emittedEvents.filter(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
    expect(toolUseBlocks.length).toBe(1);
    expect(toolUseBlocks[0].content_block.name).toBe('bash');

    // Ham <tool_call> etiketi düz metin olarak SIZMAMALI
    const textOut = emittedEvents
      .filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
      .map(e => e.delta.text)
      .join('');
    expect(textOut).not.toContain('<tool_call>');

    // stop_reason 'tool_use' olmalı
    const msgDelta = emittedEvents.find(e => e.type === 'message_delta');
    expect(msgDelta?.delta?.stop_reason).toBe('tool_use');
  });

  it('deferFinalize: iki turu tek mesajda birleştirir, message_stop yalnız finalize ile gelir (otomatik-devam çekirdeği)', () => {
    const mockRequest: AnthropicRequest = {
      model: 'deepseek',
      messages: [{ role: 'user', content: 'test' }],
      tools: [{ name: 'bash', description: 'Runs bash', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
    };
    const events: any[] = [];
    const adapter = new AnthropicAdapter(mockRequest, (e) => events.push(e));
    adapter.setDeferFinalize(true);
    adapter.start();

    // TUR 1: sadece metin özeti (hiç tool yok) + [DONE]
    adapter.processChunk('data: {"v": "Tamam, iş bitti."}\n\n');
    adapter.processChunk('\ndata: [DONE]\n\n');
    // Ertelenmiş — message_stop HENÜZ gelmemeli
    expect(events.some(e => e.type === 'message_stop')).toBe(false);

    // TUR 2 (probe): tool_call eklenir
    const tc = `<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call>`;
    adapter.processChunk('data: {"v": "' + tc.replace(/\n/g, '\\n').replace(/"/g, '\\"') + '"}\n\n');

    // Kesin kapat
    adapter.finalize();

    // Tool eklenmiş, stop_reason tool_use, tek bir message_stop olmalı
    const toolUse = events.filter(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
    expect(toolUse.length).toBe(1);
    const stop = events.find(e => e.type === 'message_delta');
    expect(stop?.delta?.stop_reason).toBe('tool_use');
    expect(events.filter(e => e.type === 'message_stop').length).toBe(1);
    expect(events.filter(e => e.type === 'message_start').length).toBe(1);
  });
});

describe('AnthropicAdapter - Güvenlik & Limitler', () => {
  const bashTool = {
    name: 'bash',
    description: 'Runs bash',
    input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  };
  const makeReq = (): AnthropicRequest => ({
    model: 'deepseek',
    messages: [{ role: 'user', content: 'test' }],
    tools: [bashTool],
  });
  const feed = (adapter: AnthropicAdapter, toolCallBody: string) => {
    adapter.start();
    const esc = toolCallBody.replace(/\n/g, '\\n').replace(/"/g, '\\"');
    adapter.processChunk(`data: {"v": "${esc}"}\n\n`);
    adapter.finish();
  };
  const toolUses = (events: any[]) => events.filter(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  const text = (events: any[]) => events.filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta').map(e => e.delta.text).join('');

  it('__proto__ içeren tool argümanını reddeder (prototype pollution)', () => {
    const events: any[] = [];
    const adapter = new AnthropicAdapter(makeReq(), (e) => events.push(e));
    feed(adapter, `<tool_call>\n{"name":"bash","arguments":{"__proto__":{"x":1}}}\n</tool_call>`);
    expect(toolUses(events).length).toBe(0);
    expect(text(events)).toContain('yasaklı anahtar');
  });

  it('name string değilse tool_use üretmez', () => {
    const events: any[] = [];
    const adapter = new AnthropicAdapter(makeReq(), (e) => events.push(e));
    feed(adapter, `<tool_call>\n{"name":{"a":1},"arguments":{"command":"ls"}}\n</tool_call>`);
    expect(toolUses(events).length).toBe(0);
  });

  it('arguments düz obje değilse tool_use üretmez', () => {
    const events: any[] = [];
    const adapter = new AnthropicAdapter(makeReq(), (e) => events.push(e));
    feed(adapter, `<tool_call>\n{"name":"bash","arguments":"ls -la"}\n</tool_call>`);
    expect(toolUses(events).length).toBe(0);
  });

  it('10MB üstü tampon akışı güvenlik için keser (OOM koruması)', () => {
    const events: any[] = [];
    const adapter = new AnthropicAdapter(makeReq(), (e) => events.push(e));
    adapter.start();
    // newline/kapanış olmayan devasa tek parça → lineBuffer cap'i aşar
    adapter.processChunk('a'.repeat(10 * 1024 * 1024 + 100));
    // Kesimden sonra gelen chunk'lar yok sayılmalı
    adapter.processChunk('data: {"v": "ekstra"}\n\n');
    adapter.finish();
    expect(text(events)).toContain('BUFFER_LIMIT');
    expect(events.some(e => e.type === 'message_stop')).toBe(true);
  });
});
