# Takip

Zara Türkiye'de bir ürünü dakikada bir kontrol eder; ürün yeniden satışa çıkınca ya da hedef fiyata
düşünce Telegram'a mesaj atar, bilgisayarda bildirim gösterir ve ürün sayfasını tarayıcıda açar.
Satın almayı sen tamamlarsın (Zara otomatik sepet işlemlerini engelliyor, ödeme de banka onayı ister).

## Telegram'ı bağlama (bir kez)

1. Telegram'da **@BotFather** ile konuş: `/newbot` yaz, bir ad ve kullanıcı adı ver. Sana `123456789:ABC...` biçiminde bir **token** verir.
2. Oluşan botun sohbetini aç ve **Başlat**'a bas (`/start`).
3. Bu klasörde çalıştır: `node src/telegram-setup.js <token>`

Telegram'a "Zara takip bağlandı" mesajı gelir. İzleyici ayarı kendisi yeniden okur, yeniden başlatmak gerekmez.

## Komutlar

| Komut | Ne yapar |
| --- | --- |
| `npm run check:dry` | Şimdi bir kez kontrol eder, hiçbir şey göndermez |
| `npm run notify:test` | Tüm kanallara test bildirimi yollar |
| `npm test` | Testleri çalıştırır |
| `powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1` | Arka plan görevini kurar ve başlatır |
| `powershell -ExecutionPolicy Bypass -File scripts\uninstall-task.ps1` | Görevi durdurur ve kaldırır |

Günlük: `logs\zara-takip.log`

## Ayarlar (`config.json`)

- `watches[].targetPrice`: hedef fiyat (TL). Bu fiyat ve altı alarm verir.
- `watches[].sizes`: istediğin bedenler, örn. `["M", "L"]`. Boş bırakılırsa her beden alarm verir.
- `watches[].colorIncludesAny`: renk adında geçmesi gereken kelimeler.
- `watches[].anyDiscount`: `true` ise hatırlatma yapılmaz, sonraki her fiyat düşüşü de haber verilir.
  `targetPrice` normal fiyatın 1 TL altına yazılır; böylece indirimli stok gelince de alarm verir.
- `type: "product"`: tek bir ürün (referans numarasıyla). `type: "search"`: aramayla bulunan benzer ürünler.
- `pollSeconds`: kontrol aralığı (saniye). Ürün satıştayken `hotPollSeconds` kullanılır.
- `healthcheckUrl`: isteğe bağlı. healthchecks.io ping adresi yazarsan, bilgisayar kapanıp kontroller durduğunda o servis seni uyarır.
- `notify.pushover`: isteğe bağlı. iPhone sessizdeyken de çalan alarm için.

## GitHub Actions ile ücretsiz çalıştırma

`.github/workflows/takip.yml` iş akışı GitHub'ın sunucularında her çalıştırıldığında tek kontrol yapar.
GitHub'ın kendi zamanlayıcısı (`schedule`) güvenilmez olduğundan (günde yalnızca birkaç kez tetikleniyor)
asıl saat **cron-job.org**'dur: iş akışını GitHub API'siyle (`workflow_dispatch`) başlatır. İş akışındaki
`schedule` yalnızca yedektir. Gerekenler:

1. Depo GitHub'a gönderilir (sık çalıştırma yalnızca herkese açık depoda ücretsizdir).
2. Depo ayarlarında gizli değişkenler tanımlanır: `ZARA_TELEGRAM_TOKEN`, `ZARA_TELEGRAM_CHAT_ID`
   ve isteğe bağlı `ZARA_HEALTHCHECK_URL` (healthchecks.io ping adresi).
3. Yalnızca bu depoya, yalnızca "Actions: Read and write" izniyle sınırlı bir fine-grained GitHub anahtarı oluşturulur.
4. cron-job.org'da bu anahtarla şu adrese `POST` yapan işler kurulur
   (`Authorization: Bearer <anahtar>`, `Accept: application/vnd.github+json`, gövde `{"ref":"main"}`, saat dilimi Europe/Istanbul):
   `https://api.github.com/repos/cozalss/z/actions/workflows/takip.yml/dispatches`
   - **z takip 5dk:** her saat, 2-7-12-…-57. dakikalarda.
   - **z gece 00-25:** her gece 00:00–00:25 arası dakikada bir (Zara fiyat düşüşlerini bu aralıkta yayınlıyor).
   - **z 1 ocak aksam:** 1 Ocak 18:00–23:59 arası dakikada bir (kış indiriminin en olası başlangıcı); 2 Ocak'ta kendiliğinden biter.
   - **z sezon 25-31 aralik / z sezon ocak / z sezon 1-15 subat:** indirim sezonunda (25 Aralık – 15 Şubat) çift dakikalarda;
     5 dakikalık işle birlikte iki kontrol arası en fazla 2 dakika. Her biri dönemi bitince kendiliğinden kapanır.
5. healthchecks.io'da 5 dakikalık bir kontrol açılır ve Telegram'a bağlanır; iş akışı her çalışmada oraya ping atar.
   Ping 20 dakika gelmezse (sistem durduysa) Telegram'a uyarı gelir.
6. Actions sekmesinden "Takip" iş akışı bir kez elle çalıştırılır; Telegram'a "kuruldu ve çalışıyor" mesajı gelmelidir.

Ne zaman ne olur:
- **Kırmızı çalışma** (GitHub e-posta atar, nöbetçiye `/fail` gider) yalnızca önemli bir alarm (hedef fiyat,
  ürün satışta, fiyat düşüşü, ÇALIŞMIYOR) **art arda iki çalışmada** Telegram'a ulaşamadığında ya da kayıt
  dosyası yazılamadığında olur. Tek seferlik Telegram aksaklığı bir sonraki çalışmada kendiliğinden yeniden
  denenir; günlük "çalışıyor" gibi sıradan notların kaybı hiçbir zaman alarm sayılmaz. Telegram her
  gönderimi 4 kez dener (2, 4, 8 sn arayla).
- **Zara'ya ulaşılamazsa** çalışma yeşil kalır (kesinti boyunca her çalışmada e-posta gelmesin diye),
  nöbetçiye "yaşıyorum" sinyali gitmez; art arda 3 başarısızlıkta Telegram'a "ÇALIŞMIYOR" uyarısı gider,
  20 dakika sinyal gelmezse nöbetçi de ayrıca uyarır.
- **Bir kaynak** (ürün sayfası ya da arama) hata verip diğeri çalışırsa takip sürer; bu durum 12 kontrol
  boyunca sürerse bir kez "kısmen çalışıyor" bildirimi gelir.
- **Nöbetçi sinyali** kontrolün kendi sonucuna göre gider. GitHub önbelleği yeni kaydı bazen birkaç saniye
  geç gösterdiği için "kayıt kaydedildi mi" kontrolü yanlış DOWN ürettiğinden kaldırıldı; gerçekten
  kaybolan bir kayıt bir sonraki çalışmada "uzun ara" olarak görünür.
- İki kontrol arası 60 dakikayı aşarsa "... çalışmadı" uyarısı gelir.
- Ürünle ilgili alarmlar Telegram'a **ürün fotoğrafıyla** gelir. Fotoğraf Zara'dan indirilemez ya da
  Telegram kabul etmezse alarm aynı metin ve düğmeyle yazılı olarak gider; fotoğraf alarmı hiçbir zaman engellemez.
- **Stok raporu:** Actions → Takip → Run workflow → "stock_report" işaretlenirse, listedeki ürünlerden istediğin
  bedeni stokta olanlar fiyatı ne olursa olsun hemen gönderilir (alarmları etkilemez).
- **Test bildirimi:** Actions → Takip → Run workflow → "test_notify" işaretlenirse, izlenen kabanlardan birinin
  fotoğrafıyla örnek bir bildirim gelir (kontrol yapılmaz).

Aynı anda hem burada hem Windows'ta çalıştırırsan her alarm iki kez gelir.

## Kendi sunucunda çalıştırma (7/24)

Ubuntu/Debian bir sunucuda (Node.js 20+ kurulu):

```bash
sudo useradd --system --create-home zara
sudo mkdir -p /opt/zara-takip && sudo chown zara: /opt/zara-takip
# proje dosyalarını (src, scripts, deploy, package.json, config.json) /opt/zara-takip içine kopyala
cd /opt/zara-takip
sudo -u zara mkdir -p data logs
sudo -u zara node src/run.js --dry-run   # ÖNCE BUNU DENE
```

Son komut `Kontrol bitti: ...` yazıp hatasız bitiyorsa Zara bu sunucuya yanıt veriyor demektir.
`HTTP 403` görürsen Zara o sunucunun IP'sini engelliyor: başka bir sağlayıcı/konum dene ya da evdeki bilgisayarda kal.

Çalışıyorsa servisi kur:

```bash
sudo cp deploy/zara-takip.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now zara-takip
journalctl -u zara-takip -f      # canlı günlük
```

Sunucuda Windows bildirimi ve tarayıcı açma yoktur; alarmlar Telegram'dan gelir. Sunucu devreye girince
evdeki görevi `scripts\uninstall-task.ps1` ile kaldırabilir ya da yedek olarak açık bırakabilirsin (iki kopya
çalışırsa her alarm iki kez gelir).

## Bilmen gerekenler

- İzleyici bu bilgisayarda çalışır: bilgisayar kapalı ya da uykudaysa kontrol yapılmaz.
- Günde bir kez "çalışıyor" mesajı gelir. Gelmiyorsa sistem durmuş demektir.
- Art arda 6 kontrol başarısız olursa "ÇALIŞMIYOR" uyarısı gelir.
