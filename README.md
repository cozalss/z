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
- `type: "product"`: tek bir ürün (referans numarasıyla). `type: "search"`: aramayla bulunan benzer ürünler.
- `pollSeconds`: kontrol aralığı (saniye). Ürün satıştayken `hotPollSeconds` kullanılır.
- `healthcheckUrl`: isteğe bağlı. healthchecks.io ping adresi yazarsan, bilgisayar kapanıp kontroller durduğunda o servis seni uyarır.
- `notify.pushover`: isteğe bağlı. iPhone sessizdeyken de çalan alarm için.

## GitHub Actions ile ücretsiz çalıştırma

`.github/workflows/takip.yml` iş akışı GitHub'ın sunucularında 5 dakikada bir tek kontrol yapar
(GitHub'ın izin verdiği en sık aralık; yoğun saatlerde gecikebilir). Gerekenler:

1. Depo GitHub'a gönderilir (5 dakikalık aralık yalnızca herkese açık depoda ücretsizdir).
2. Depo ayarlarında iki gizli değişken tanımlanır: `ZARA_TELEGRAM_TOKEN` ve `ZARA_TELEGRAM_CHAT_ID`.
3. Actions sekmesinden "Takip" iş akışı bir kez elle çalıştırılır; Telegram'a "kuruldu ve çalışıyor" mesajı gelmelidir.

Kırmızı (başarısız) bir çalışma Zara'ya ulaşılamadığını gösterir; art arda 6 başarısızlıkta Telegram'a
"ÇALIŞMIYOR" uyarısı gider. İki kontrol arası 60 dakikayı aşarsa "... çalışmadı" uyarısı gelir.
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
