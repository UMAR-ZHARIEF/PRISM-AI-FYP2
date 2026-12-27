# Notis Persetujuan Data Biometrik

**Versi 1.2.0, berkuat kuasa dari 28 Disember 2026**

Notis ini meminta anda, sebagai ibu bapa atau penjaga sah, sama ada anda bersetuju kepada PRISM-AI memproses data wajah anak anda untuk dua tujuan: kehadiran automatik, dan menganggar penglibatan anak anda (tumpuan dan perasaan) semasa pelajaran.

Anda boleh menjawab **Ya** atau **Tidak**. Mana-mana pilihan adalah baik. **Menolak tidak menjejaskan hak anak anda untuk bersekolah** — kami akan menggunakan kaedah kehadiran manual sebaliknya (guru memanggil nama setiap kanak-kanak).

---

## 1. Mengapa kami memerlukan persetujuan nyata anda

Undang-undang Malaysia memperlakukan data wajah sebagai **"data peribadi sensitif"** di bawah Akta Perlindungan Data Peribadi 2010, selepas pindaan 2024 [Akta A1727, Seksyen 3(c), berkuat kuasa 1 April 2025]. Ini bermakna kami tidak boleh memprosesnya tanpa **persetujuan bertulis nyata** anda [PDPA Seksyen 40].

Kerana anak anda berusia di bawah 18 tahun, hanya **anda, ibu bapa atau penjaga sah**, boleh memberi persetujuan ini — bukan anak [Akta Kontrak 1950, Seksyen 11; PDPA Seksyen 4 definisi "orang yang berkenaan"].

## 2. Apakah "data wajah"

Apabila anak anda berada di hadapan kamera di dalam kelas, AI **tidak** menyimpan gambar. Sebaliknya, ia menukar imej kepada senarai 512 nombor ("embedding wajah") yang menerangkan geometri wajah anak anda — seperti cap jari unik, tetapi diperbuat daripada nombor.

Nombor-nombor ini kemudian dibandingkan dengan embedding semua murid yang berdaftar untuk mengenal pasti anak anda.

**Kami tidak menyimpan gambar asal.** Hanya senarai nombor.

**Semasa pelajaran, kamera di dalam kelas juga menganggar perasaan pada wajah anak anda.** Semasa kamera berjalan, ia melihat wajah anak anda kira-kira setiap 10 saat dan mencatatkan satu perkataan bagi perasaan yang dilihatnya: focused (fokus), happy (gembira), upset (sedih atau marah), atau worried (risau). Setiap kali ia melihat, kami menyimpan rekod pendek: murid yang mana satu, perkataan perasaan, sama ada anak anda kelihatan fokus, nilai keyakinan daripada model, masa, dan nama kelas. Kami tidak menyimpan sebarang gambar.

Perkataan perasaan ini adalah anggaran. Ia mungkin tidak tepat.

## 3. Apa yang akan kami lakukan dengannya

Jika anda bersetuju, kami akan:

1. Menangkap wajah anak anda sekali semasa pendaftaran (di pejabat sekolah, dengan kehadiran anda jika diminta).
2. Menjana embedding daripada tangkapan tersebut.
3. Menyimpan embedding dalam fail data sebelah-pelayan pada mesin AI sekolah.
4. Menggunakannya untuk menanda anak anda hadir semasa pelajaran di dalam kelas.
5. Semasa pelajaran, menganggar tahap penglibatan anak anda, dan menyimpan ringkasan hariannya. Guru anak anda dan pentadbir sekolah boleh melihat anggaran ini.

Kami **tidak** akan:

- Menggunakan data wajah untuk pemasaran.
- Berkongsi dengan pihak ketiga (selain pemproses awan Supabase, yang memegang pangkalan data di bawah kontrak).
- Menggunakannya untuk mengenal pasti anak anda dalam mana-mana foto di luar pengambilan kehadiran.
- Melatih model AI untuk kegunaan komersial.
- Menggunakan anggaran perasaan untuk gred, rekod tingkah laku, atau sebarang keputusan tentang anak anda.

## 4. Berapa lama kami menyimpannya

Kami akan memadamkan embedding apabila **mana-mana** daripada ini berlaku, yang mana paling awal:

- Anak anda meninggalkan sekolah (tempoh tangguh 90 hari untuk pendaftaran semula).
- Anda menarik balik persetujuan.
- Akhir tahun akademik (persetujuan semula pada awal tahun baharu).

Apabila kami memadam, nombor dibuang daripada fail data pada mesin AI sekolah.

**Anggaran perasaan disimpan secara berasingan daripada data wajah anak anda.** Kami menyimpannya selagi anak anda berdaftar dengan sekolah. Ia dipadam apabila rekod anak anda dibuang daripada sistem sekolah. Anda juga boleh meminta kami memadamkannya lebih awal, pada bila-bila masa, menggunakan titik hubungan dalam Seksyen 10.

## 5. Hak anda untuk menarik balik

Anda boleh menarik balik persetujuan **pada bila-bila masa, untuk sebarang sebab, tanpa penjelasan**. Untuk menarik balik:

- Buka Portal Ibu Bapa.
- Cari kad "Biometric Consent" untuk anak anda.
- Klik butang "Withdraw" untuk membuka skrin persetujuan, kemudian rakamkan keputusan anda di sana.

Kami akan:

- Merekodkan penarikan balik anda serta-merta. Anggaran perasaan untuk anak anda berhenti, dan perubahan ini berkuat kuasa dalam masa kira-kira satu minit.
- Menyekat sebarang pendaftaran baharu wajah anak anda.
- Membuang data wajah anak anda daripada mesin AI sekolah. Pentadbir sekolah melakukan ini secara manual, jadi ia tidak berlaku secara automatik.

Sebelum pentadbir membuang data wajah tersebut, kamera mungkin masih mengecam anak anda semasa pengambilan kehadiran. Anak anda sentiasa boleh ditandakan hadir melalui panggilan nama. Anda boleh meminta sekolah membuang data wajah lebih awal, menggunakan titik hubungan dalam Seksyen 10.

Anda boleh menyemak status penarikan balik dalam Portal Ibu Bapa pada bila-bila masa. Jika data wajah belum dibuang, sila ingatkan pihak sekolah melalui titik hubungan dalam Seksyen 10.

**Tiada hukuman** kepada anak atau anda untuk menarik balik.

## 6. Hak anda untuk menolak dari awal

Anda boleh memilih **"Tidak"** di bawah. Jika anda begitu:

- Kami tidak akan menangkap atau menyimpan sebarang data wajah untuk anak anda, dan kami tidak akan merekodkan sebarang anggaran perasaan untuk anak anda.
- Anak anda akan ditanda hadir menggunakan kehadiran manual (guru memanggil nama setiap murid).
- Ini **tidak** akan menjejaskan markah, rekod tingkah laku, kedudukan sekolah, atau sebarang perkara lain anak anda.

Anda boleh menukar fikiran kemudian (dalam mana-mana arah) pada bila-bila masa melalui Portal Ibu Bapa.

## 7. Keselamatan

Embedding adalah:

- Senarai nombor, bukan gambar.
- Dihantar melalui sambungan sulit (HTTPS).
- Disimpan dalam fail data sebelah-pelayan pada mesin AI sekolah, bukan dalam pangkalan data sekolah.
- Boleh diakses hanya oleh pentadbir sistem.

Tindakan pentadbiran (pendaftaran, pembuangan, memulakan dan menghentikan AI, tandaan kehadiran, dan perubahan pengguna) direkodkan dalam log audit. Bacaan rutin data tidak direkodkan satu persatu.

Kami mengikuti Standard Perlindungan Data Peribadi PDPA 2015 (keselamatan, pengekalan, integriti).

## 8. Jika sesuatu yang salah berlaku

Jika data anak anda terdedah secara tidak sengaja (cth., pelanggaran pangkalan data), kami akan:

- Memberitahu Pesuruhjaya Perlindungan Data Peribadi dalam tempoh **72 jam**.
- Memberitahu anda, secara bertulis, tanpa kelewatan yang tidak perlu.
- Menerangkan apa yang berlaku, data apa yang terjejas, dan apa yang kami lakukan.

Lihat Seksyen 11 [Dasar Privasi](/privacy?lang=bm) kami untuk protokol pelanggaran penuh.

## 9. Hak anda yang lain

Anda mempunyai hak untuk:

- **Bertanya** data apa yang kami pegang tentang anak anda [PDPA Seksyen 30].
- **Membetulkan** sebarang kesilapan [Seksyen 34].
- **Menarik balik** persetujuan (Seksyen 5 di atas).
- **Menerima** data dalam format boleh dibaca-mesin dan minta kami menghantarnya ke tempat lain (hak kemudahalihan PDPA di bawah pindaan 2024).
- **Mengadu** kepada Jabatan Perlindungan Data Peribadi di https://www.pdp.gov.my/ jika anda tidak berpuas hati dengan cara kami mengendalikan ini.

## 10. Hubungi

Untuk sebarang pertanyaan tentang Notis ini:

- **Pegawai Perlindungan Data**: Director of PRISM-AI, forprojectdump@gmail.com
- **Pejabat Sekolah**: Tulis kepada guru anak anda melalui kad Contact Teacher dalam Portal Ibu Bapa; alamat dan nombor telefon sekolah akan dipaparkan di sana setelah pejabat sekolah mengesahkannya.

Untuk aduan bebas:

- **Jabatan Perlindungan Data Peribadi (JPDP)**: https://www.pdp.gov.my/
- **Borang aduan dalam talian**: https://aduan.pdp.gov.my/

---

**Jika anda pernah menjawab Ya kepada versi Notis ini yang lebih awal, sila baca semula dan beri jawapan baharu.** Apa yang berubah bergantung pada versi yang anda jawab:

- **Versi 1.0.0** meliputi kehadiran sahaja. Menganggar penglibatan anak anda (tumpuan dan perasaan) semasa pelajaran ialah penggunaan baharu data wajah anak anda.
- **Versi 1.1.0** sudah meliputi kehadiran dan penglibatan. Senarai perkataan perasaan telah berubah: dahulu ada sepuluh, kini ada empat (focused, happy, upset, atau worried).

Sebelum anda menjawab, kehadiran melalui kamera diteruskan untuk anak anda atas jawapan "Ya" terdahulu anda, tetapi kami menghentikan sementara perekodan bacaan perasaan dan tumpuan untuk anak anda. Jika anda menjawab Ya, perekodan bermula atau disambung semula. Jika anda menjawab Tidak, langkah dalam Seksyen 5 terpakai.

## Keputusan anda

> Sila pilih satu pilihan di bawah.

**○ Ya, saya bersetuju.** Saya adalah ibu bapa atau penjaga sah anak yang dinamakan. Saya telah membaca dan memahami Notis ini. Saya memberi PRISM-AI persetujuan nyata untuk menangkap, menyimpan, dan menggunakan data wajah anak saya untuk kehadiran automatik, dan untuk menganggar penglibatan anak saya (tumpuan dan perasaan) semasa pelajaran, sebagaimana diterangkan di atas. Saya memahami bahawa saya boleh menarik balik persetujuan ini pada bila-bila masa.

**○ Tidak, saya tidak bersetuju.** Sila tanda kehadiran anak saya secara manual (guru memanggil nama). Tiada anggaran perasaan akan direkodkan untuk anak saya. Hak anak saya untuk bersekolah tidak terjejas. Saya memahami bahawa saya boleh menukar keputusan ini kemudian.

---

*Versi Bahasa Inggeris bagi Notis ini tersedia [di sini](/biometric-consent).*
