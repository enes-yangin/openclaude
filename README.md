# 🆓 OpenClaude

Anthropic'in efsanevi yazılım geliştirme aracı olan `claude-code` CLI'ı (Komut Satırı Arayüzü) tamamen **ücretsiz** olarak ve alternatif yapay zeka modelleriyle (örneğin DeepSeek) kullanmanızı sağlayan yerel bir Proxy (Köprü) sunucusudur.

Normalde `claude-code` sadece Anthropic'in ücretli API'leri ile çalışır. **OpenClaude**, bilgisayarınızda araya girerek Claude Code'un gönderdiği ağ isteklerini yakalar ve ücretsiz web tarayıcı arayüzleri (DeepSeek Web) üzerinden işleyerek geri döndürür. Böylece Claude Code, karşısında Anthropic API'si var sanırken aslında arka planda sizin seçtiğiniz ücretsiz yapay zeka modeli (Tool Use / Araç kullanımı yetenekleriyle) çalışır.

## ✨ Özellikler
- **Tamamen Ücretsiz:** DeepSeek'in web arayüzü üzerinden çalıştığı için hiçbir API ücreti ödemezsiniz.
- **Tool Use (Araç Kullanımı) Simülasyonu:** Dosya okuma, dosya yazma, komut satırında kod çalıştırma (bash/powershell) gibi Claude Code'a has yetenekler ücretsiz modellerin anlayacağı formata (Prompt Engineering ile) çevrilir.
- **Fetch Injection:** Selenium/Puppeteer gibi sayfadan yavaş "veri kazıma (scraping)" yöntemleri yerine; tarayıcı içerisinde gizlice modelin kendi ağ API'lerine istek atılır. Bu sayede Cloudflare vs. engellerine takılmazsınız ve hız API seviyesindedir.
- **Proof-of-Work Çözümü:** DeepSeek'in her isteğe uyguladığı PoW (`DeepSeekHashV1`) anti-bot bulmacası, DeepSeek'in kendi WASM çözücüsü çağrılarak otomatik çözülür.
- **Otomatik-Devam:** Model bir turda araç çağırmayı unutup "yaptım" özeti yazarsa, proxy otomatik bir devam turu tetikleyip aracı çalıştırır — ikinci bir mesaj yazmanız gerekmez (`DS_AUTO_CONTINUE`).
- **Güvenlik & Dayanıklılık:** Sunucu yalnızca `127.0.0.1`'e bağlanır ve token doğrulaması yapar; kaynak limitleri (10MB tampon, kuyruk sınırı, timeout) ve tarayıcı çökmesinde otomatik kurtarma (recovery) içerir.

## 🛠️ Kurulum

### Ön Gereksinimler
- Bilgisayarınızda **Node.js** (v18 veya üzeri) yüklü olmalıdır.

### Adım Adım Kurulum

1. Projeyi klonlayıp dizinine girin:
   ```bash
   git clone https://github.com/enes-yangin/openclaude.git
   cd openclaude
   ```

2. Gerekli kütüphaneleri (bağımlılıkları) kurun:
   ```bash
   npm install
   ```

3. Uygulamayı derleyin:
   ```bash
   npm run build
   ```

4. Global olarak komutu bilgisayarınıza kaydedin (Böylece bilgisayarınızın her yerinden erişebilirsiniz):
   ```bash
   npm link
   ```

## 🚀 Kullanım

Kurulumu tamamladıktan sonra, projenizde kod yazmak istediğiniz herhangi bir klasöre gidin ve terminale sadece şu komutu yazın:

```bash
openclaude
```
*(Alternatif olarak doğrudan proje klasöründeyken `npm run claude` da yazabilirsiniz.)*

### İlk Çalıştırma:
1. `openclaude` komutunu girdiğinizde gerekirse otomatik olarak `.env` oluşturulur ve **ilk kullanımda PoW WASM modülü indirilir**.
2. Arka planda bir Chrome tarayıcı penceresi açılıp `chat.deepseek.com`'a gider.
3. Tarayıcıda **DeepSeek hesabınıza üye girişi yapmanız** istenecektir. Sadece bir defaya mahsus giriş yapın (oturum kaydedilir).
4. Giriş yaptıktan sonra sistem token'ı otomatik yakalar; tarayıcı arka planda açık kalır ve hemen ardından `claude-code` arayüzü terminalinizde belirir.
5. Artık İngilizce veya Türkçe olarak "Şu dosyayı oku ve bana bir React butonu yap", "Terminalden npm install axios komutunu çalıştır" gibi isteklerinizi girebilirsiniz. Sistem araçları kullanarak işlemi DeepSeek ile tamamlar!

> ⚠️ Açılan Chromium penceresini **kapatmayın** (proxy onun üzerinden çalışır). Alt-Tab / simge durumuna küçültebilirsiniz.

## ⚙️ Yapılandırma (Ortam Değişkenleri)

Proje dizinindeki `.env` dosyasından ayarlanır (ilk çalıştırmada `.env.example`'dan otomatik oluşturulur):

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `PORT` | `3099` | Proxy portu (yalnız `127.0.0.1`'e bağlanır). |
| `PROXY_AUTH_TOKEN` | `deepseek-proxy` | Client ↔ proxy güvenlik anahtarı. `openclaude` bunu otomatik `ANTHROPIC_AUTH_TOKEN` olarak geçer. |
| `DS_DEBUG` | `0` | `1` yaparsanız modelin ham çıktısını `debug-last-response.txt`'e yazar. |
| `DS_MIN_INTERVAL_MS` | `800` | İstekler arası asgari bekleme (ms) — 429/ban koruması. `0` ile kapatılır. |
| `DS_AUTO_CONTINUE` | `1` | Model araç çağırmayı atlarsa otomatik devam turu. `0` ile kapatılır. |

## ⚠️ Uyarılar ve Riskler
- **Bağlantı Stabilite:** Web sitelerinin gizli API'lerini kullandığımız için, DeepSeek veya diğer sağlayıcılar yoğun saatlerde geç yanıt verebilir.
- **Kişisel Veriler:** Kurumsal dosyalarınızı ve hassas şifre içeren (örn. `.env`) dosyalarınızı ücretsiz platformlarda analiz ettirirken dikkatli olun. Açık platformlarda gönderilen kodlar model eğitiminde kullanılabilir.

---
*Proje "Reverse Proxy" mantığı ile çalışır ve sisteminizde 3099 portunu kullanarak `claude-code` ile haberleşir.*
