# Free Claude Code (OpenClaude)

Anthropic'in efsanevi yazılım geliştirme aracı olan `claude-code` CLI'ı (Komut Satırı Arayüzü) tamamen **ücretsiz** olarak ve alternatif yapay zeka modelleriyle (örneğin DeepSeek) kullanmanızı sağlayan yerel bir Proxy (Köprü) sunucusudur.

Normalde `claude-code` sadece Anthropic'in ücretli API'leri ile çalışır. **Free Claude Code**, bilgisayarınızda araya girerek Claude Code'un gönderdiği ağ isteklerini yakalar ve ücretsiz web tarayıcı arayüzleri (DeepSeek Web) üzerinden işleyerek geri döndürür. Böylece Claude Code, karşısında Anthropic API'si var sanırken aslında arka planda sizin seçtiğiniz ücretsiz yapay zeka modeli (Tool Use / Araç kullanımı yetenekleriyle) çalışır.

## ✨ Özellikler
- **Tamamen Ücretsiz:** DeepSeek'in web arayüzü üzerinden çalıştığı için hiçbir API ücreti ödemezsiniz.
- **Tool Use (Araç Kullanımı) Simülasyonu:** Dosya okuma, dosya yazma, komut satırında kod çalıştırma (bash/powershell) gibi Claude Code'a has yetenekler ücretsiz modellerin anlayacağı formata (Prompt Engineering ile) çevrilir.
- **Fetch Injection:** Selenium/Puppeteer gibi sayfadan yavaş "veri kazıma (scraping)" yöntemleri yerine; tarayıcı içerisinde gizlice modelin kendi ağ API'lerine istek atılır. Bu sayede Cloudflare vs. engellerine takılmazsınız ve hız API seviyesindedir.
- **Zaman Aşımı Koruması (Keep-Alive):** Claude Code'un uzun süreli işlemlerde bağlantıyı koparmaması için arka planda sahte SSE (Server-Sent Events) ping'leri ve ZWSP karakterleri gönderilerek stabilite sağlanır.

## 🛠️ Kurulum

### Ön Gereksinimler
- Bilgisayarınızda **Node.js** (v18 veya üzeri) yüklü olmalıdır.

### Adım Adım Kurulum

1. Proje dizinine terminalden gidin:
   ```bash
   cd "Free claude code"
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
1. Komutu girdiğinizde size hangi yapay zekayı kullanmak istediğinizi soracaktır (Şu an için en stabili **1) DeepSeek (Web)** seçeneğidir).
2. Seçimden sonra arka planda bir Chrome tarayıcı penceresi açılacaktır.
3. Tarayıcıda (örneğin chat.deepseek.com) **üye girişi yapmanız** istenecektir. Sadece bir defaya mahsus giriş yapın.
4. Siz giriş yaptıktan sonra sistem bunu algılar, tarayıcı arka planda açık kalmaya devam eder ve hemen ardından `claude-code` orijinal arayüzü terminalinizde belirir.
5. Artık İngilizce veya Türkçe olarak "Şu dosyayı oku ve bana bir React butonu yap", "Terminalden npm install axios komutunu çalıştır" gibi isteklerinizi girebilirsiniz. Sistem araçları kullanarak işlemi DeepSeek ile tamamlayacaktır!

## ⚠️ Uyarılar ve Riskler
- **Bağlantı Stabilite:** Web sitelerinin gizli API'lerini kullandığımız için, DeepSeek veya diğer sağlayıcılar yoğun saatlerde geç yanıt verebilir.
- **Kişisel Veriler:** Kurumsal dosyalarınızı ve hassas şifre içeren (örn. `.env`) dosyalarınızı ücretsiz platformlarda analiz ettirirken dikkatli olun. Açık platformlarda gönderilen kodlar model eğitiminde kullanılabilir.

---
*Proje "Reverse Proxy" mantığı ile çalışır ve sisteminizde 3099 portunu kullanarak `claude-code` ile haberleşir.*
