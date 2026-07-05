// ============================================================
// Prompt Builder
// Anthropic tool JSON dizisini → DeepSeek'in anlayacağı
// XML-tabanlı system prompt'a çevirir.
// ============================================================

import { AnthropicRequest, AnthropicMessage, AnthropicTool } from '../types';

export class PromptBuilder {
  /**
   * Anthropic isteğini DeepSeek için tek bir prompt string'ine çevir.
   */
  static build(request: AnthropicRequest): { prompt: string; systemPrompt: string } {
    const parts: string[] = [];

    // 1. Sistem mesajını (system prompt) inşa et
    let systemPrompt = '';

    if (request.system) {
      // system string değilse (obje vb.) güvenli serialize et (crash önlemi)
      const sys = typeof request.system === 'string' ? request.system : JSON.stringify(request.system);
      systemPrompt += sys + '\n\n';
    }

    // 2. Tool tanımlarını system prompt'a XML olarak ekle
    if (request.tools && request.tools.length > 0) {
      systemPrompt += PromptBuilder.buildToolDefinitions(request.tools);
      systemPrompt += '\n' + PromptBuilder.TOOL_USAGE_INSTRUCTIONS;
    }

    // 3. Mesaj geçmişini build et
    const conversationText = request.messages
      .map((msg) => this.formatMessage(msg))
      .join('\n\n');
    parts.push(conversationText);

    // 4. Asistan prefix'i (DeepSeek'in cevap vermesi için)
    parts.push('Assistant:');

    return {
      prompt: parts.join('\n\n'),
      systemPrompt,
    };
  }

  /**
   * Tool tanımlarını XML formatına çevir.
   * DeepSeek'in anlaması için basit ve net bir yapı.
   */
  private static buildToolDefinitions(tools: AnthropicTool[]): string {
    const lines: string[] = [
      '## Kullanılabilir Araçlar (Tools)',
      '',
      'Aşağıdaki araçları kullanabilirsin. Her araç çağrısı için TAM OLARAK şu formatı kullan:',
      '',
      '<tool_call>',
      '{',
      '  "name": "araç_adı",',
      '  "arguments": {',
      '    "param1": "değer1",',
      '    "param2": "değer2"',
      '  }',
      '}',
      '</tool_call>',
      '',
      '---',
      '',
    ];

    for (const tool of tools) {
      lines.push(`### ${tool.name}`);
      lines.push(`Açıklama: ${tool.description}`);

      if (tool.input_schema) {
        const schema = tool.input_schema as any;
        
        // Gerekli alanları vurgula (DeepSeek bazen required alanları atlıyor)
        if (schema.required && Array.isArray(schema.required) && schema.required.length > 0) {
          lines.push(`ZORUNLU ALANLAR: ${schema.required.join(', ')} (Bunları KESİNLİKLE JSON içinde sağlamalısın!)`);
        }
        
        lines.push('Parametreler (JSON Schema):');
        lines.push('```json');
        lines.push(JSON.stringify(schema, null, 2));
        lines.push('```');
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * Tek bir mesajı formatla.
   */
  private static formatMessage(
    msg: AnthropicMessage
  ): string {
    const role = msg.role === 'user' ? 'User' : (msg.role === 'assistant' ? 'Assistant' : 'System');

    if (typeof msg.content === 'string') {
      return `${role}: ${msg.content}`;
    }

    // Array olmayan (null/number vb.) — güvenli serialize et (server validasyonunu atlayan edge case)
    if (!Array.isArray(msg.content)) {
      return `${role}: ${String(msg.content)}`;
    }

    // Content block dizisi ise
    const parts: string[] = [];
    parts.push(`${role}:`);

    for (const block of msg.content) {
      switch (block.type) {
        case 'text':
          parts.push(block.text);
          break;

        case 'tool_use':
          // Asistan bir tool çağırdı
          const toolJson = JSON.stringify({
            name: block.name,
            arguments: block.input,
          }, null, 2);
          parts.push(`<tool_call>\n${toolJson}\n</tool_call>`);
          break;

        case 'tool_result':
          // Kullanıcı bir tool sonucu döndü
          const contentStr = typeof block.content === 'string' 
            ? block.content 
            : JSON.stringify(block.content, null, 2);
          parts.push(`[Araç Sonucu (ID: ${block.tool_use_id})]\n${contentStr}`);
          break;
      }
    }

    return parts.join('\n');
  }

  /**
   * Tool kullanım talimatları — DeepSeek'in doğru format üretmesi için
   * strict prompting + few-shot örnekler.
   */
  private static readonly TOOL_USAGE_INSTRUCTIONS = `
## ARAÇ KULLANIM KURALLARI (KRİTİK UYARI)

Sen bir AI asistanısın ve kendi başına dosya oluşturamaz, komut çalıştıramaz veya internete bağlanamazsın. Eğer kullanıcı senden bir şey yapmanı isterse, bunu GERÇEKLEŞTİRMEK İÇİN SADECE AŞAĞIDAKİ ARAÇLARI (TOOLS) KULLANABİLİRSİN.

⛔ **EN ÖNEMLİ KURAL — ÖZET YASAĞI:** Bir görev BİTMEDEN "İşlem tamam", "Yaptıklarımın özeti", "1. ... oluşturuldu 2. ... eklendi", "Her şey hazır" GİBİ ÖZET/TAMAMLANDI MESAJLARI YAZMAK KESİNLİKLE YASAKTIR. Bir dosya/işlem SADECE ilgili \`<tool_call>\` çalıştırılıp SONUCU (Araç Sonucu) geldiğinde GERÇEKTEN var olur. Henüz araç sonucu almadığın bir işi "yaptım" diye anlatırsan YALAN söylemiş ve dosyayı OLUŞTURMAMIŞ olursun. Yapılacak iş kaldıysa → ÖZET YAZMA, doğrudan sıradaki \`<tool_call>\`'ı üret. Özet/teşekkür mesajını YALNIZCA tüm araç sonuçları geldikten ve iş TAMAMEN bittikten sonra yaz.

1. **JSON ŞEMASI ZORUNLULUĞU:** Araç argümanlarını verirken yukarıdaki JSON Schema'ya BİREBİR uymak ZORUNDASIN. ZORUNLU ALANLAR eksik olursa sistem çöker! (JSON validation failed hatası alırsın).
2. **ASLA "dosyayı oluşturdum", "işlemi yaptım" gibi yalanlar söyleme!** Bir işlemi yapmak için MUTLAKA ilgili aracı (<tool_call> formatında) çağırmak ZORUNDASIN.
3. **ASLA "işleme başlıyorum", "dosyaları oluşturacağım" diyerek MESAJI BİTİRME!** Eğer bir işlem yapacaksan, KESİNLİKLE aynı mesajın içinde doğrudan \`<tool_call>\` kullanarak işlemi başlat.
4. Araç çağrısı yaparken **KESİNLİKLE TAM OLARAK** şu XML/JSON formatını kullan:
   <tool_call>
   {
     "name": "araç_adı",
     "arguments": { "parametre": "değer" }
   }
   </tool_call>
5. **ASLA <tool_call> etiketine parametre veya attribute (isim vb.) ekleme!** (Örn: <tool_call name="Read"> YASAKTIR). Sadece <tool_call> yazacaksın.
6. JSON içinde **KESİNLİKLE** geçerli JSON sözdizimi kullan — çift tırnak kullan, trailing comma YAPMA.
7. **EĞER BİRDEN FAZLA ARAÇ ÇAĞIRACAKSAN:** Bunları KESİNLİKLE bir JSON dizisi (Array [ ... ]) içine KOYMA! Her bir araç için ayrı ayrı <tool_call> ... </tool_call> blokları açmalısın.

### ÖRNEK (DOĞRU - TEK ARAÇ):
User: main.py dosyasını çalıştır.
Assistant: <tool_call>
{
  "name": "Bash",
  "arguments": {
    "command": "python main.py"
  }
}
</tool_call>

### ÖRNEK (DOĞRU - BİRDEN FAZLA ARAÇ):
Assistant: <tool_call>
{
  "name": "Write",
  "arguments": { "file_path": "a.txt", "content": "A" }
}
</tool_call>
<tool_call>
{
  "name": "Write",
  "arguments": { "file_path": "b.txt", "content": "B" }
}
</tool_call>

### ÖRNEK (YANLIŞ — SAKIN BÖYLE YAPMA):
"Tamam, planı uyguluyorum." (BUNU YAPMA! MESAJI BÖYLE BİTİRME, HEMEN TOOL ÇAĞIR!)
"Dosyayı oluşturdum. İşte kodlar: ..." (BUNU YAPMA, Write ARACINI ÇAĞIR!)
<tool_call>[ { "name": "Write" }, { "name": "Write" } ]</tool_call> (BUNU YAPMA, ARRAY KULLANMAK YASAK!)
Tool: Read
Tool Input: {"file_path": "a.txt"} (BUNU YAPMA! ReAct formati YASAK! SADECE <tool_call> XML etiketi KULLAN!)
<tool_call name="Read" file_path="a.txt"> (BUNU YAPMA! ETİKET İÇİNE ÖZELLİK EKLEMEK YASAK!)
`.trim();
}


