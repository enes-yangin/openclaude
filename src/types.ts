// ============================================================
// Paylaşılan Tip Tanımları
// Claude Code ↔ DeepSeek Proxy
// ============================================================

/** Anthropic API'den gelen mesaj isteği */
export interface AnthropicRequest {
  model: string;
  messages: AnthropicMessage[];
  system?: string;
  tools?: AnthropicTool[];
  max_tokens: number;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
}

export interface AnthropicMessage {
  role: 'user' | 'assistant' | 'system';
  content: string | AnthropicContentBlock[];
}

export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string | any[] };

/** Anthropic tool tanımı */
export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

// ============================================================
// Anthropic SSE Yanıt Tipleri
// ============================================================

export type AnthropicSSEEvent =
  | MessageStartEvent
  | ContentBlockStartEvent
  | ContentBlockDeltaEvent
  | ContentBlockStopEvent
  | MessageDeltaEvent
  | MessageStopEvent
  | PingEvent;

export interface MessageStartEvent {
  type: 'message_start';
  message: {
    id: string;
    type: 'message';
    role: 'assistant';
    model: string;
    stop_reason: null;
    stop_sequence: null;
    usage: { input_tokens: number; output_tokens: number };
  };
}

export interface ContentBlockStartEvent {
  type: 'content_block_start';
  index: number;
  content_block: {
    type: 'text';
    text: '';
  } | {
    type: 'tool_use';
    id: string;
    name: string;
    input: {};
  };
}

export interface ContentBlockDeltaEvent {
  type: 'content_block_delta';
  index: number;
  delta: {
    type: 'text_delta';
    text: string;
  } | {
    type: 'input_json_delta';
    partial_json: string;
  };
}

export interface ContentBlockStopEvent {
  type: 'content_block_stop';
  index: number;
}

export interface MessageDeltaEvent {
  type: 'message_delta';
  delta: {
    stop_reason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use';
    stop_sequence: string | null;
  };
  usage: { output_tokens: number };
}

export interface MessageStopEvent {
  type: 'message_stop';
}

export interface PingEvent {
  type: 'ping';
}

// ============================================================
// DeepSeek Web API Tipleri
// ============================================================

/** DeepSeek'in iç API'sine gönderilen istek */
export interface DeepSeekRequest {
  prompt: string;
  parent_message_id?: string;
  conversation_id?: string;
  thinking_enabled?: boolean;
  search_enabled?: boolean;
}

/** DeepSeek SSE chunk yapısı — reverse-engineering sonrası güncellenir */
export interface DeepSeekSSEDelta {
  type: 'text' | 'thinking' | 'error' | 'finish';
  content?: string;
  finish_reason?: string;
}

// ============================================================
// Provider Soyutlama Katmanı
// ============================================================

export interface LLMProvider {
  /** Provider'ın görünen adı (hata mesajları için) */
  name: string;

  /** Provider'ı hazırla (login, oturum kontrolü vb.) */
  initialize(): Promise<void>;

  /**
   * Streaming olarak içerik üret.
   * @param request Anthropic formatında gelen istek
   * @param onEvent Anthropic SSE event'i fırlatma callback'i
   */
  stream(request: AnthropicRequest, onEvent: (event: AnthropicSSEEvent) => void): Promise<void>;

  /** Provider'ın çalışır durumda olup olmadığını kontrol et */
  healthCheck(): Promise<boolean>;
}

// ============================================================
// Tool Call İç Yapıları
// ============================================================

/** DeepSeek'ten dönen ham tool call */
export interface ParsedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Tool call parse sonucu */
export interface ToolParseResult {
  success: boolean;
  toolCall?: ParsedToolCall;
  error?: string;
  rawJson?: string;
}
