import { AnthropicRequest } from '../types';

/**
 * Tüm LLM motorlarının (DeepSeek Web, OpenRouter vb.)
 * uygulaması gereken standart arayüz.
 * Bu arayüz, sağlayıcının detaylarını gizleyerek (örneğin Web scraping vs API)
 * sadece standart Anthropic nesneleri alınmasını ve verilmesini sağlar.
 */
export interface LLMProvider {
  /**
   * Sağlayıcının benzersiz kimliği (örn: 'deepseek-web', 'openrouter')
   */
  readonly id: string;

  /**
   * Sağlayıcının görünen adı
   */
  readonly name: string;

  /**
   * Sağlayıcının türü (örn: 'fetch_injection', 'api')
   */
  readonly type: string;

  /**
   * Başlangıç işlemleri (tarayıcıyı ayağa kaldırma vb.)
   */
  initialize(): Promise<void>;

  /**
   * İsteği işler ve hazır Anthropic SSE event'lerini geri döndürür.
   * Her sağlayıcı, kendi spesifik yanıt formatını (OpenAI SSE, DeepSeek Patch vb.)
   * bu metodun içinde Anthropic formatına çevirmekle yükümlüdür.
   * 
   * @param request Orijinal Anthropic isteği
   * @param onEvent Çevrilmiş Anthropic event'lerini iletecek callback
   * @param signal Opsiyonel iptal sinyali (client bağlantısı koparsa akışı durdurur)
   */
  streamMessage(request: AnthropicRequest, onEvent: (event: any) => void, signal?: AbortSignal): Promise<void>;

  /**
   * Sağlayıcının anlık olarak çalışır durumda olup olmadığını döndürür.
   */
  healthCheck(): Promise<boolean>;

  /**
   * Kaynakları serbest bırakır.
   */
  close(): Promise<void>;
}
