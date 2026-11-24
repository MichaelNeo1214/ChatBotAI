# Katalog Lengkap Fitur Web AI Chatbot

Dokumen ini berisi katalog fitur untuk membangun platform AI chatbot berbasis web dengan pengalaman seperti ChatGPT, Gemini, DeepSeek, dan AI workspace modern lainnya. Daftar mencakup pengalaman percakapan, kemampuan AI, produktivitas, pengelolaan akun, administrasi, keamanan, serta rancangan database dan roadmap.

## Keterangan prioritas

- **[CORE]** — Fitur dasar yang sebaiknya tersedia sejak versi awal.
- **[RECOMMENDED]** — Fitur yang sangat meningkatkan pengalaman dan kelengkapan produk.
- **[ADVANCED]** — Fitur lanjutan untuk pengembangan platform yang lebih matang.
- **[REQUIRED]** — Persyaratan penting untuk keamanan, privasi, atau keandalan sistem.

---

# 1. Chat Interface dan Conversation Management

**Prioritas: [CORE]**

## 1.1 Basic Chat
- [ ] New Chat untuk membuat percakapan baru.
- [ ] Streaming response agar jawaban muncul secara bertahap.
- [ ] Stop Generating untuk menghentikan proses generasi.
- [ ] Regenerate Response untuk menghasilkan ulang jawaban.
- [ ] Continue Generating untuk melanjutkan jawaban yang terpotong.
- [ ] Edit prompt pengguna dan kirim ulang.
- [ ] Copy seluruh jawaban.
- [ ] Select dan copy sebagian teks jawaban.
- [ ] Like dan dislike pada jawaban AI.
- [ ] Timestamp setiap pesan.
- [ ] Indikator AI sedang memproses atau menghasilkan jawaban.
- [ ] Auto-scroll yang tidak mengganggu saat pengguna membaca pesan lama.
- [ ] Mendukung percakapan multi-turn dengan konteks pesan sebelumnya.
- [ ] Menampilkan status request: queued, processing, completed, failed, atau cancelled.

## 1.2 Chat History
- [ ] Menyimpan percakapan pengguna.
- [ ] Auto-generate judul berdasarkan pesan awal.
- [ ] Rename conversation.
- [ ] Delete conversation.
- [ ] Archive conversation.
- [ ] Pin conversation.
- [ ] Search chat history.
- [ ] Filter berdasarkan tanggal.
- [ ] Filter berdasarkan model AI.
- [ ] Sort terbaru, terlama, atau alfabetis.
- [ ] Trash atau Recently Deleted untuk pemulihan percakapan.
- [ ] Restore conversation.
- [ ] Infinite scroll atau pagination.
- [ ] Sinkronisasi riwayat antarperangkat.
- [ ] Bulk select, bulk archive, dan bulk delete.

## 1.3 Advanced Conversation
- [ ] Branch Conversation untuk membuat cabang dari pesan tertentu.
- [ ] Regenerate mulai dari pesan tertentu.
- [ ] Compare Responses untuk membandingkan jawaban beberapa model.
- [ ] Fork Chat untuk menggandakan percakapan.
- [ ] Share conversation melalui tautan.
- [ ] Public dan private conversation.
- [ ] Export percakapan ke TXT, PDF, Markdown, HTML, atau JSON.
- [ ] Import chat history dari file yang didukung.
- [ ] Share satu pesan tanpa membagikan seluruh percakapan.
- [ ] Menampilkan sumber/citation yang terkait dengan jawaban.
- [ ] Menampilkan detail penggunaan tool pada jawaban yang memakai tools.

---

# 2. Temporary Chat dan Session Management

**Prioritas: [CORE]**

## 2.1 Temporary Chat
- [ ] Tombol Temporary Chat atau ikon incognito.
- [ ] Temporary Chat tidak muncul di daftar chat history reguler.
- [ ] Temporary Chat tidak membuat atau memperbarui long-term memory secara default.
- [ ] Temporary Chat tidak menggunakan personal memory secara default, kecuali pengguna mengaktifkannya secara eksplisit.
- [ ] Temporary Chat memiliki aturan retensi tersendiri.
- [ ] Indikator visual yang jelas saat Temporary Chat aktif.
- [ ] Pengguna dapat mengakhiri sesi sementara.
- [ ] Opsi mengonversi Temporary Chat menjadi regular chat, bila kebijakan produk mengizinkan.
- [ ] Lampiran pada Temporary Chat mengikuti kebijakan retensi yang sama.
- [ ] Temporary Chat tidak ikut pencarian chat history reguler.
- [ ] Temporary Chat tidak ikut personalisasi masa depan.

**Catatan implementasi:** Temporary Chat tidak otomatis berarti data langsung terhapus dari semua sistem. Tentukan retensi database, log keamanan, backup, penyimpanan lampiran, dan proses penghapusan secara transparan. Jangan menjanjikan data tidak disimpan apabila sistem masih menyimpannya.

## 2.2 Session Management
- [ ] Session ID unik untuk setiap sesi.
- [ ] User ID sebagai pemilik sesi.
- [ ] Session expiration.
- [ ] Session timeout karena tidak aktif.
- [ ] Automatic session restore.
- [ ] Multiple active sessions.
- [ ] Device/session management.
- [ ] Logout dari semua perangkat.
- [ ] Session persistence setelah browser ditutup.
- [ ] Guest session tanpa login.
- [ ] Konversi guest session ke account terdaftar.
- [ ] Session isolation agar konteks antarpengguna tidak tercampur.
- [ ] Revokasi sesi secara individual.
- [ ] Batas jumlah sesi aktif, jika dibutuhkan.

## 2.3 Chat Privacy Controls
- [ ] Chat History on/off.
- [ ] Memory on/off.
- [ ] Data usage preferences.
- [ ] Delete individual chat.
- [ ] Clear all chat history.
- [ ] Export personal data.
- [ ] Delete account dan data sesuai kebijakan retensi.
- [ ] Pengaturan apakah percakapan boleh digunakan untuk peningkatan layanan.
- [ ] Halaman penjelasan privasi dan retensi data.

---

# 3. AI Model Selector dan Model Configuration

**Prioritas: [CORE]**

## 3.1 Model Selection
- [ ] Model selector.
- [ ] Dukungan multiple AI providers.
- [ ] Model switching di tengah percakapan dengan pengelolaan konteks yang sesuai.
- [ ] Default model preference.
- [ ] Automatic model selection/router.
- [ ] Fast response mode.
- [ ] Reasoning mode.
- [ ] High-quality response mode.
- [ ] Coding mode.
- [ ] Creative mode.
- [ ] Low-latency mode.
- [ ] Model description dan daftar kemampuan.
- [ ] Konfigurasi model per pengguna atau paket.
- [ ] Model fallback ketika provider utama error.
- [ ] Model usage limits.
- [ ] Token usage indicator.
- [ ] Context window indicator.
- [ ] Compare models.
- [ ] Informasi kemampuan attachment per model.
- [ ] Informasi kemampuan image generation per model.
- [ ] Informasi kemampuan web search per model.
- [ ] Informasi kemampuan audio/voice per model.

## 3.2 Advanced Model Parameters
- [ ] Temperature.
- [ ] Top-p.
- [ ] Maximum output tokens.
- [ ] Frequency penalty.
- [ ] Presence penalty.
- [ ] Seed, jika provider mendukung.
- [ ] Custom system instruction.
- [ ] Structured JSON output.
- [ ] Streaming on/off.
- [ ] Parameter hanya ditampilkan pada Advanced Settings.
- [ ] Validasi parameter berdasarkan kemampuan provider/model.

---

# 4. Image Generation dan Image Understanding

**Prioritas: [RECOMMENDED]**

## 4.1 Image Generation
- [x] Text-to-Image.
- [x] Generate image langsung dari percakapan.
- [x] Pilihan rasio gambar: 1:1, 16:9, 9:16, 4:3, dan rasio lain yang didukung.
- [x] Pilihan resolusi.
- [x] Pilihan jumlah gambar.
- [x] Pilihan gaya gambar.
- [x] Prompt enhancement.
- [x] Image variation.
- [x] Generate ulang gambar.
- [x] Download hasil gambar.
- [x] Save ke image library.
- [x] Image generation history.
- [x] Generate berdasarkan gambar referensi.
- [x] Generate beberapa variasi sekaligus.
- [x] Menampilkan status proses dan error generation.

## 4.2 Image Editing
- [x] Edit image menggunakan instruksi teks.
- [x] Image-to-Image.
- [x] Inpainting.
- [x] Outpainting.
- [x] Background removal.
- [x] Object removal.
- [x] Object replacement.
- [x] Image enhancement.
- [x] Image upscaling.
- [x] Style transformation.
- [x] Crop dan resize.
- [x] Format conversion.
- [x] Edit berdasarkan area terpilih menggunakan mask/brush.
- [x] Simpan versi hasil edit.

## 4.3 Image Understanding
- [x] Upload image lalu bertanya tentang isinya.
- [x] OCR atau ekstraksi teks dari gambar.
- [x] Analisis screenshot.
- [x] Analisis chart dan diagram.
- [x] Analisis dokumen hasil scan.
- [x] Analisis grafik.
- [x] Analisis foto produk.
- [x] Tanya jawab berdasarkan beberapa gambar.
- [x] Image comparison.
- [x] Menyebutkan bagian gambar yang menjadi dasar jawaban bila didukung model.

**Catatan implementasi:** Image generation dan image understanding merupakan kemampuan berbeda. Backend perlu mengetahui provider/model mana yang mendukung tiap kemampuan. Tombol pada frontend harus terhubung ke layanan yang benar-benar tersedia.

---

# 5. File Upload, Document Understanding, dan Knowledge Base

**Prioritas: [RECOMMENDED]**

## 5.1 File Upload
- [ ] Drag-and-drop upload.
- [ ] Multiple file upload.
- [ ] Upload progress.
- [ ] File preview.
- [ ] Remove attachment sebelum dikirim.
- [ ] Validasi ukuran file.
- [ ] Validasi tipe/MIME file.
- [ ] File upload history.
- [ ] Reuse uploaded files.
- [ ] File expiration dan deletion settings.
- [ ] Malware scanning atau pemeriksaan file berbahaya.
- [ ] Batas jumlah lampiran per pesan.

## 5.2 Format File yang Dapat Didukung
Dukungan sebenarnya bergantung pada parser, layanan pemrosesan, dan model yang digunakan.

| Kategori | Format contoh | Kegunaan |
|---|---|---|
| Dokumen | PDF, DOCX, TXT, MD | Membaca dan merangkum dokumen |
| Spreadsheet | XLSX, CSV | Analisis data dan tabel |
| Presentasi | PPTX | Membaca dan merangkum slide |
| Gambar | PNG, JPG, JPEG, WEBP | Vision dan OCR |
| Kode | PY, JS, TS, HTML, CSS, JSON | Analisis source code |
| Audio | MP3, WAV, M4A | Transkripsi dan analisis audio |
| Video | MP4, MOV, WEBM | Analisis video bila didukung |

## 5.3 Document Understanding
- [ ] Ask questions about uploaded files.
- [ ] Summarize document.
- [ ] Extract key points.
- [ ] Extract tables.
- [ ] Compare multiple documents.
- [ ] Generate report from documents.
- [ ] Document citations atau referensi halaman.
- [ ] Preview halaman dokumen.
- [ ] Reprocess document.
- [ ] Pengelolaan file yang gagal diproses.

## 5.4 Knowledge Base dan RAG
- [ ] Create knowledge base.
- [ ] Upload knowledge documents.
- [ ] Document indexing.
- [ ] Text chunking.
- [ ] Embeddings generation.
- [ ] Semantic search.
- [ ] Retrieval-Augmented Generation (RAG).
- [ ] Metadata filtering.
- [ ] Collection management.
- [ ] Source citations.
- [ ] Re-index documents.
- [ ] Delete individual documents.
- [ ] Update documents.
- [ ] Knowledge base access control.
- [ ] Menghubungkan knowledge base ke assistant/project.
- [ ] Menampilkan sumber yang benar-benar digunakan untuk menyusun jawaban.

---

# 6. Web Search dan Deep Research

**Prioritas: [RECOMMENDED]**

## 6.1 Web Search
- [x] Search the Web.
- [x] Search otomatis berdasarkan kebutuhan prompt.
- [x] Search manual melalui tombol.
- [x] Search result cards.
- [x] Website title dan domain.
- [x] Website favicon.
- [x] Link sumber.
- [x] Citation markers pada jawaban.
- [x] Open source URL.
- [x] Read URL.
- [x] Summarize webpage.
- [ ] Search image.
- [x] Search berita terbaru.
- [x] Search berdasarkan rentang tanggal.
- [x] Search berdasarkan domain tertentu.
- [x] Multiple source retrieval.
- [x] Source relevance ranking.
- [x] Source deduplication.
- [x] Search progress indicator.
- [x] Penanganan halaman yang gagal diakses.
- [x] Filter sumber berdasarkan jenis atau domain.

## 6.2 Deep Research
- [x] Membuat research plan.
- [x] Memecah pertanyaan menjadi beberapa subtopik.
- [x] Melakukan beberapa pencarian.
- [x] Membaca halaman web.
- [x] Membandingkan informasi dari berbagai sumber.
- [x] Mencari sumber yang berlawanan.
- [x] Memverifikasi fakta.
- [x] Membuat rangkuman hasil riset.
- [x] Menampilkan sumber dan sitasi.
- [x] Menghasilkan laporan terstruktur.
- [x] Export laporan ke PDF atau DOCX.
- [x] Menampilkan status dan progres riset.
- [x] Menghentikan proses riset.
- [x] Menyimpan riwayat riset.
- [x] Melanjutkan riset yang belum selesai bila arsitektur mendukung.

---

# 7. Scheduled Tasks dan Reminders

**Prioritas: [RECOMMENDED]**

## 7.1 Scheduled Tasks
- [ ] Create scheduled task melalui prompt.
- [ ] Create task melalui form.
- [ ] One-time schedule.
- [ ] Recurring schedule.
- [ ] Daily schedule.
- [ ] Weekly schedule.
- [ ] Monthly schedule.
- [ ] Custom schedule.
- [ ] Specific date and time.
- [ ] Timezone detection dan pengaturan timezone.
- [ ] Task description.
- [ ] Task status: active, paused, completed, failed.
- [ ] Edit task.
- [ ] Pause task.
- [ ] Resume task.
- [ ] Delete task.
- [ ] Run now.
- [ ] Next execution time.
- [ ] Last execution time.
- [ ] Execution history.
- [ ] Task failure notification.
- [ ] Retry mechanism.
- [ ] Retry limit dan backoff policy.
- [ ] Prevent duplicate execution.

## 7.2 Contoh Scheduled Tasks
- [ ] Reminder: mengingatkan pengguna belajar pada waktu tertentu.
- [ ] Daily briefing: membuat rangkuman berita setiap pagi.
- [ ] Recurring report: membuat laporan mingguan.
- [ ] Monitoring: memeriksa perubahan informasi dari sumber yang diizinkan.
- [ ] Follow-up: mengingatkan pengguna menindaklanjuti pekerjaan.
- [ ] Learning: memberikan materi belajar secara berkala.

## 7.3 Notification System
- [ ] In-app notification.
- [ ] Browser push notification.
- [ ] Email notification.
- [ ] Notification center.
- [ ] Mark as read.
- [ ] Mark all as read.
- [ ] Notification history.
- [ ] Notification preferences.
- [ ] Quiet hours.
- [ ] Notification category filtering.
- [ ] Notification retry dan delivery status.

**Catatan backend:** Jangan mengandalkan `setTimeout()` di browser untuk task terjadwal. Gunakan scheduler server-side, database task, worker/queue, execution records, retry policy, dan sistem notifikasi. Task harus tetap berjalan ketika pengguna menutup browser.

---

# 8. Memory dan Personalization

**Prioritas: [RECOMMENDED]**

## 8.1 Memory System
- [ ] Enable/Disable Memory.
- [ ] Save memory.
- [ ] View saved memories.
- [ ] Edit memory.
- [ ] Delete memory.
- [ ] Clear all memories.
- [ ] Auto-detect useful memory.
- [ ] User-approved memory.
- [ ] Memory categories.
- [ ] Memory search.
- [ ] Memory conflict detection.
- [ ] Memory expiration.
- [ ] Memory usage indicator.
- [ ] Membedakan memory dari chat history.
- [ ] Mengontrol memory yang boleh dipakai pada tiap percakapan.

## 8.2 Jenis Memory
- [ ] Preferences: bahasa dan gaya jawaban.
- [ ] Projects: proyek yang sedang dikerjakan.
- [ ] Learning: topik yang sedang dipelajari.
- [ ] Work: konteks pekerjaan.
- [ ] Instructions: cara AI menjawab.
- [ ] General context: informasi relevan yang tidak sensitif.

## 8.3 Personalization
- [ ] Preferred language.
- [ ] Preferred response length.
- [ ] Preferred response style.
- [ ] Formal/casual tone.
- [ ] Preferred coding language.
- [ ] Preferred formatting.
- [ ] Custom user instructions.
- [ ] Default model.
- [ ] Default response mode.
- [ ] Personal profile.

**Catatan:** Chat History menyimpan percakapan, sedangkan Memory menyimpan informasi terpilih untuk personalisasi. Menghapus salah satunya tidak harus otomatis menghapus yang lain; jelaskan dan implementasikan perilakunya secara konsisten.

---

# 9. Custom AI Assistant dan AI Agents

**Prioritas: [RECOMMENDED]**

## 9.1 Assistant Builder
- [ ] Create assistant.
- [ ] Assistant name.
- [ ] Assistant description.
- [ ] Assistant profile image.
- [ ] Custom system instruction.
- [ ] Custom behavior.
- [ ] Custom response style.
- [ ] Preferred model.
- [ ] Custom greeting message.
- [ ] Conversation starters.
- [ ] Upload knowledge files.
- [ ] Enable/disable tools.
- [ ] Enable/disable web search.
- [ ] Enable/disable image generation.
- [ ] Enable/disable file analysis.
- [ ] Save assistant configuration.
- [ ] Duplicate assistant.
- [ ] Edit assistant.
- [ ] Delete assistant.
- [ ] Preview assistant.

## 9.2 Assistant Library
- [ ] My Assistants.
- [ ] Featured Assistants.
- [ ] Recently Used.
- [ ] Search Assistants.
- [ ] Categories.
- [ ] Favorite Assistant.
- [ ] Public Assistants.
- [ ] Private Assistants.
- [ ] Shared Assistants.
- [ ] Assistant ratings dan feedback.
- [ ] Assistant visibility dan permission controls.

## 9.3 Contoh Kategori Assistant
- [ ] Coding Assistant: debugging, refactoring, code review.
- [ ] Study Assistant: belajar, menjelaskan, latihan soal.
- [ ] Writing Assistant: artikel, novel, proofreading.
- [ ] Data Analyst: analisis data dan visualisasi.
- [ ] Research Assistant: pencarian dan sintesis sumber.
- [ ] Business Assistant: dokumen dan analisis bisnis.

## 9.4 AI Agent Capabilities
- [ ] Planning.
- [ ] Multi-step task execution.
- [ ] Tool calling.
- [ ] Function calling.
- [ ] Agent status.
- [ ] Task progress.
- [ ] Human approval checkpoint.
- [ ] Task cancellation.
- [ ] Execution logs.
- [ ] Tool execution history.
- [ ] Agent memory.
- [ ] Agent permissions.
- [ ] Agent error recovery.
- [ ] Execution budget dan batas langkah.

**Perbedaan konsep:** Custom Assistant memiliki instruksi dan konfigurasi khusus. Agent dapat merencanakan dan menjalankan beberapa langkah menggunakan tools yang diizinkan.

---

# 10. Projects dan Workspace

**Prioritas: [RECOMMENDED]**

## 10.1 Projects
- [ ] Create Project.
- [ ] Project name.
- [ ] Project description.
- [ ] Project icon.
- [ ] Project color.
- [ ] Project instructions.
- [ ] Project-specific memory/context.
- [ ] Project file upload.
- [ ] Add existing chat to project.
- [ ] Move chat between projects.
- [ ] Remove chat from project.
- [ ] Delete project.
- [ ] Archive project.
- [ ] Project search.
- [ ] Project activity.

## 10.2 Workspace
- [ ] Workspace dashboard.
- [ ] Project folders.
- [ ] Chat collections.
- [ ] Document collections.
- [ ] Shared files.
- [ ] Recent activity.
- [ ] Favorite projects.
- [ ] Workspace-level instructions.
- [ ] Workspace-level access permission.
- [ ] Multiple workspaces.

## 10.3 Collaboration
- [ ] Invite members.
- [ ] Share project.
- [ ] Read-only permission.
- [ ] Editor permission.
- [ ] Owner permission.
- [ ] Shared AI conversations.
- [ ] Collaborative workspace.
- [ ] Activity logs.
- [ ] Member management.
- [ ] Revoke access.

---

# 11. Voice Chat dan Audio

**Prioritas: [RECOMMENDED]**

## 11.1 Voice Input
- [ ] Microphone button.
- [ ] Speech-to-Text.
- [ ] Real-time transcription.
- [ ] Audio upload.
- [ ] Multiple audio format support.
- [ ] Language detection.
- [ ] Transcription preview.
- [ ] Edit transcript before sending.
- [ ] Push-to-talk.
- [ ] Voice activity detection.

## 11.2 Voice Output
- [ ] Text-to-Speech.
- [ ] Read response aloud.
- [ ] Pause/resume audio.
- [ ] Playback speed.
- [ ] Voice selection.
- [ ] Voice language selection.
- [ ] Audio playback history.
- [ ] Stop audio.

## 11.3 Live Voice Conversation
- [ ] Realtime microphone streaming.
- [ ] Natural conversation turn-taking.
- [ ] Voice activity detection.
- [ ] Interrupt AI response.
- [ ] Live transcript.
- [ ] Speaker indicator.
- [ ] Audio session controls.
- [ ] Switch between text and voice.

## 11.4 Audio Tools
- [ ] Audio transcription.
- [ ] Audio summarization.
- [ ] Meeting notes.
- [ ] Speaker diarization, bila didukung.
- [ ] Extract action items.
- [ ] Translate audio.
- [ ] Summarize podcast atau rekaman.
- [ ] Audio file preview dan playback.

---

# 12. Canvas dan Document Editor

**Prioritas: [RECOMMENDED]**

- [ ] Open in Canvas.
- [ ] Create document.
- [ ] Rich text editor.
- [ ] Markdown editor.
- [ ] Code editor.
- [ ] Inline editing.
- [ ] Ask AI to rewrite selected text.
- [ ] Ask AI to expand selected text.
- [ ] Ask AI to shorten selected text.
- [ ] Fix grammar.
- [ ] Improve clarity.
- [ ] Change tone.
- [ ] Generate outline.
- [ ] Generate title.
- [ ] Generate summary.
- [ ] Version history.
- [ ] Undo/redo.
- [ ] Copy document.
- [ ] Export document.
- [ ] Download as DOCX/PDF/Markdown.
- [ ] Save to workspace.
- [ ] Autosave dan recovery draft.
- [ ] Compare document versions.

---

# 13. Code Interpreter dan Data Analysis

**Prioritas: [RECOMMENDED]**

## 13.1 Data Analysis
- [ ] Upload CSV.
- [ ] Upload XLSX.
- [ ] Read spreadsheet.
- [ ] Data cleaning.
- [ ] Data transformation.
- [ ] Data filtering.
- [ ] Data aggregation.
- [ ] Statistical analysis.
- [ ] Descriptive statistics.
- [ ] Data visualization.
- [ ] Chart generation.
- [ ] Table generation.
- [ ] Trend analysis.
- [ ] Data comparison.
- [ ] Forecasting dengan model yang sesuai.
- [ ] Generate analytical report.
- [ ] Export analyzed dataset.

## 13.2 Code Interpreter
- [ ] Execute Python code.
- [ ] Eksekusi kode dalam sandbox terisolasi.
- [ ] Generate code.
- [ ] Debug code.
- [ ] Run code.
- [ ] Display execution output.
- [ ] Display errors.
- [ ] Generate charts.
- [ ] Create downloadable files.
- [ ] Create ZIP files.
- [ ] Install dependencies yang diizinkan.
- [ ] Save execution results.
- [ ] Execution timeout.
- [ ] CPU dan memory limits.
- [ ] Filesystem isolation.
- [ ] Network access policy.

## 13.3 Data Visualization
- [ ] Bar chart.
- [ ] Line chart.
- [ ] Pie chart.
- [ ] Scatter plot.
- [ ] Histogram.
- [ ] Area chart.
- [ ] Heatmap.
- [ ] Interactive tables.
- [ ] Download chart image.
- [ ] Export chart data.

**Catatan keamanan:** Jangan mengeksekusi kode pengguna langsung di server utama. Gunakan sandbox dengan batas CPU, memori, waktu eksekusi, filesystem, jaringan, dan hak akses.

---

# 14. Advanced Chat Tools

**Prioritas: [RECOMMENDED]**

Sediakan tombol `+` atau `Tools` di dekat input prompt untuk membuka daftar tool.

## 14.1 Daftar Tools
- [x] Web Search — mencari informasi internet.
- [x] Deep Research — melakukan riset bertahap.
- [x] Image Generation — membuat gambar.
- [x] Image Understanding — menganalisis gambar.
- [ ] File Analysis — membaca dan menganalisis file.
- [ ] Data Analysis — mengolah data.
- [ ] Code Interpreter — menjalankan kode.
- [ ] Voice — input dan output audio.
- [ ] Canvas — mengedit dokumen.
- [ ] URL Reader — membaca halaman website.
- [ ] Summarizer — merangkum teks atau dokumen.
- [ ] Translator — menerjemahkan.
- [ ] Calculator — menghitung.
- [ ] Mermaid Generator — membuat diagram.
- [ ] Diagram Generator — membuat flowchart.
- [ ] Presentation Generator — membuat presentasi.
- [ ] Document Generator — membuat dokumen.
- [ ] Spreadsheet Generator — membuat spreadsheet.

## 14.2 Tool Interaction
- [ ] Automatic tool selection.
- [ ] Manual tool selection.
- [ ] Tool availability indicator.
- [ ] Tool execution progress.
- [ ] Tool error handling.
- [ ] Tool result preview.
- [ ] Retry tool.
- [ ] Tool permission controls.
- [ ] Tool execution history.
- [ ] Menampilkan input/output tool yang aman untuk dilihat pengguna.
- [ ] Membatalkan tool call yang masih berjalan bila memungkinkan.

**Catatan:** Tool hanya ditampilkan jika didukung oleh model/provider aktif dan diizinkan oleh akun atau paket pengguna. Gunakan capability registry di backend.

---

# 15. Search, Navigation, dan Discovery

**Prioritas: [RECOMMENDED]**

## 15.1 Global Search
- [ ] Global search.
- [ ] Search conversations.
- [ ] Search messages.
- [ ] Search files.
- [ ] Search projects.
- [ ] Search assistants.
- [ ] Search scheduled tasks.
- [ ] Search generated images.
- [ ] Search by keyword.
- [ ] Search by date.
- [ ] Search by model.
- [ ] Search by file type.
- [ ] Search by conversation tags.
- [ ] Recent searches.
- [ ] Clear search history.
- [ ] Keyboard shortcut untuk search.
- [ ] Quick navigation.

## 15.2 Organization Tools
- [ ] Tags.
- [ ] Favorites.
- [ ] Pins.
- [ ] Archive.
- [ ] Folders.
- [ ] Collections.
- [ ] Custom filters.
- [ ] Sort options.
- [ ] Bulk select.
- [ ] Bulk delete.
- [ ] Bulk archive.
- [ ] Bulk export.

---

# 16. Sharing dan Export

**Prioritas: [RECOMMENDED]**

- [ ] Share conversation.
- [ ] Generate public share link.
- [ ] Revoke share link.
- [ ] Set link expiration.
- [ ] Password-protected sharing.
- [ ] Read-only shared chat.
- [ ] Hide personal information sebelum sharing.
- [ ] Share selected messages.
- [ ] Share generated image.
- [ ] Share project.
- [ ] Share document.
- [ ] Copy public link.
- [ ] Export TXT.
- [ ] Export Markdown.
- [ ] Export JSON.
- [ ] Export PDF.
- [ ] Export DOCX.
- [ ] Export HTML.
- [ ] Export CSV untuk data tertentu.
- [ ] Download attachments.
- [ ] Permission dan visibilitas link yang jelas.
- [ ] Cabut akses terhadap link yang sudah dibagikan.

---

# 17. User Account dan Settings

**Prioritas: [CORE]**

## 17.1 Account
- [ ] Register.
- [ ] Login.
- [ ] Logout.
- [ ] Email verification.
- [ ] Password reset.
- [ ] Change password.
- [ ] Change email.
- [ ] Google OAuth.
- [ ] Account profile.
- [ ] Profile picture.
- [ ] Display name.
- [ ] Account deletion.
- [ ] Account data export.
- [ ] Active sessions.
- [ ] Device management.
- [ ] Optional multi-factor authentication.

## 17.2 General Settings
- [ ] Light mode.
- [ ] Dark mode.
- [ ] System theme.
- [ ] Accent color.
- [ ] Interface language.
- [ ] Response language.
- [ ] Timezone.
- [ ] Font size.
- [ ] Compact/comfortable density.
- [ ] Sidebar collapse.
- [ ] Keyboard shortcuts.
- [ ] Sound preferences.
- [ ] Animation preferences.

## 17.3 Chat Settings
- [ ] Default model.
- [ ] Default system instruction.
- [ ] Default chat behavior.
- [ ] Chat history preference.
- [ ] Memory preference.
- [ ] Enter-to-send setting.
- [ ] Auto-scroll preference.
- [ ] Default tool selection.
- [ ] Response formatting preference.

## 17.4 Accessibility
- [ ] Keyboard navigation.
- [ ] Screen reader support.
- [ ] High contrast.
- [ ] Reduced motion.
- [ ] Focus indicators.
- [ ] Adjustable text size.
- [ ] Accessible labels.
- [ ] Captions for audio/video.
- [ ] Clear error messages.

---

# 18. Integrations dan External Connections

**Prioritas: [ADVANCED]**

## 18.1 Integrations
- [ ] Google Drive.
- [ ] Google Calendar.
- [ ] Gmail.
- [ ] Dropbox.
- [ ] OneDrive.
- [ ] GitHub.
- [ ] GitLab.
- [ ] Notion.
- [ ] Slack.
- [ ] Discord.
- [ ] Telegram.
- [ ] Microsoft Teams.
- [ ] Custom REST API.
- [ ] Webhook integration.

## 18.2 Integration Management
- [ ] Connect account.
- [ ] Disconnect account.
- [ ] OAuth authorization.
- [ ] Manage permissions.
- [ ] Refresh connection.
- [ ] Connection status.
- [ ] Revoke access.
- [ ] Select data yang boleh diakses.
- [ ] Integration logs.
- [ ] Integration error notifications.
- [ ] Token refresh dan secure credential storage.

## 18.3 Contoh Penggunaan
- [ ] Membaca jadwal pengguna dari kalender yang telah dihubungkan.
- [ ] Mencari email berdasarkan query yang diizinkan pengguna.
- [ ] Membaca file dari cloud storage yang dipilih pengguna.
- [ ] Membuat issue atau membaca repository melalui integrasi GitHub/GitLab.
- [ ] Mengirim notifikasi ke aplikasi yang dihubungkan.

**Catatan:** Gunakan otorisasi dan scope minimum. Jangan memberikan akses penuh ke akun eksternal jika fitur hanya membutuhkan akses baca tertentu.

---

# 19. Notifications dan Activity Center

**Prioritas: [RECOMMENDED]**

## 19.1 Notifications
- [ ] Notification center.
- [ ] Unread notification counter.
- [ ] Read/unread status.
- [ ] Notification categories.
- [ ] Scheduled task notifications.
- [ ] Task completed notifications.
- [ ] Task failed notifications.
- [ ] AI generation completed notifications.
- [ ] File processing completed notifications.
- [ ] Shared project notifications.
- [ ] Account security notifications.
- [ ] System announcements.
- [ ] Maintenance notifications.
- [ ] Notification preferences.
- [ ] Browser push.
- [ ] Email notifications.
- [ ] Notification history.
- [ ] Clear notifications.

## 19.2 Activity Center
- [ ] Gambar berhasil dibuat.
- [ ] Dokumen berhasil dianalisis.
- [ ] Scheduled task berhasil dijalankan.
- [ ] Export file selesai.
- [ ] Project diperbarui.
- [ ] AI agent menyelesaikan pekerjaan.
- [ ] File selesai diunggah atau diproses.
- [ ] Status aktivitas: pending, processing, completed, failed.

---

# 20. Usage, Subscription, dan Billing

**Prioritas: [ADVANCED]**

## 20.1 Usage Dashboard
- [ ] Total prompts.
- [ ] Total conversations.
- [ ] Total generated tokens.
- [ ] Input token usage.
- [ ] Output token usage.
- [ ] Model usage breakdown.
- [ ] Image generation count.
- [ ] File processing count.
- [ ] Web search count.
- [ ] Daily usage.
- [ ] Monthly usage.
- [ ] Remaining quota.
- [ ] Usage history.
- [ ] Estimated cost, bila relevan.

## 20.2 Subscription
- [ ] Free plan.
- [ ] Basic plan.
- [ ] Pro plan.
- [ ] Premium plan.
- [ ] Enterprise plan.
- [ ] Monthly subscription.
- [ ] Yearly subscription.
- [ ] Upgrade plan.
- [ ] Downgrade plan.
- [ ] Cancel subscription.
- [ ] Subscription renewal.
- [ ] Payment history.
- [ ] Invoice generation.
- [ ] Trial management.

## 20.3 Usage Limits
- [ ] Daily message limit.
- [ ] Monthly token limit.
- [ ] Per-model usage limit.
- [ ] Image generation limit.
- [ ] File upload limit.
- [ ] Maximum file size.
- [ ] Concurrent request limit.
- [ ] Rate limit.
- [ ] Temporary usage restriction.
- [ ] Admin-adjustable quota.

**Contoh matriks paket**

| Fitur | Free | Pro | Enterprise |
|---|---|---|---|
| Basic chat | Ya | Ya | Ya |
| Model pilihan | Terbatas | Lebih banyak | Custom |
| File upload | Terbatas | Lebih banyak | Custom |
| Image generation | Terbatas | Lebih banyak | Custom |
| Deep Research | Terbatas | Ya | Ya |
| Custom Assistant | Terbatas | Ya | Ya |
| Team workspace | Tidak | Opsional | Ya |
| Admin controls | Tidak | Terbatas | Lengkap |

Matriks tersebut hanya contoh rancangan produk, bukan ketentuan paket resmi provider AI.

---

# 21. Feedback dan Quality Improvement

**Prioritas: [RECOMMENDED]**

- [ ] Like response.
- [ ] Dislike response.
- [ ] Report response.
- [ ] Report incorrect information.
- [ ] Report harmful content.
- [ ] Report technical issue.
- [ ] Feedback reason.
- [ ] Optional written feedback.
- [ ] Response quality rating.
- [ ] Model quality statistics.
- [ ] Feedback analytics.
- [ ] User satisfaction metrics.
- [ ] Bug report.
- [ ] Feature request.
- [ ] Suggestion portal.
- [ ] Changelog.
- [ ] What's New section.

Feedback untuk evaluasi kualitas tidak otomatis berarti data tersebut digunakan untuk training. Kebijakan penggunaan data perlu dijelaskan secara terpisah.

---

# 22. Admin Dashboard dan System Management

**Prioritas: [ADVANCED]**

## 22.1 User Management
- [ ] List users.
- [ ] Search users.
- [ ] View user profile.
- [ ] View subscription.
- [ ] View usage statistics.
- [ ] Manage user roles.
- [ ] Suspend account.
- [ ] Reactivate account.
- [ ] Delete account.
- [ ] View login history.
- [ ] Manage user quotas.

## 22.2 AI Provider Management
- [ ] Add AI provider.
- [ ] Edit provider configuration.
- [ ] Enable/disable provider.
- [ ] Configure API endpoint.
- [ ] Manage model list.
- [ ] Manage model availability.
- [ ] Set model default.
- [ ] Set model fallback.
- [ ] Configure provider priority.
- [ ] Configure rate limits.
- [ ] Monitor provider status.
- [ ] Monitor API latency.
- [ ] Monitor API errors.
- [ ] Manage provider credentials securely.
- [ ] Test provider connection.
- [ ] Configure provider-specific capabilities.

## 22.3 System Monitoring
- [ ] Server status.
- [ ] Database status.
- [ ] Queue status.
- [ ] Worker status.
- [ ] AI provider status.
- [ ] API response time.
- [ ] Error rate.
- [ ] Request count.
- [ ] Token consumption.
- [ ] Storage consumption.
- [ ] CPU usage.
- [ ] RAM usage.
- [ ] Network usage.
- [ ] Background task monitoring.
- [ ] Audit logs.
- [ ] Error logs.
- [ ] Application logs.
- [ ] Alerting untuk kondisi abnormal.

## 22.4 Content Management
- [ ] Manage featured assistants.
- [ ] Manage public assistant directory.
- [ ] Manage categories.
- [ ] Manage system announcements.
- [ ] Manage help articles.
- [ ] Manage terms and policies.
- [ ] Manage onboarding messages.
- [ ] Manage default prompts.
- [ ] Manage suggested prompts.

## 22.5 Feature Flags
- [ ] Mengaktifkan/menonaktifkan fitur tanpa mengubah seluruh kode aplikasi.
- [ ] Mengatur fitur per pengguna.
- [ ] Mengatur fitur per subscription plan.
- [ ] Mengatur rollout bertahap.
- [ ] Mencatat perubahan feature flags.

Contoh nama feature flags:
- `ENABLE_IMAGE_GENERATION`
- `ENABLE_WEB_SEARCH`
- `ENABLE_TEMPORARY_CHAT`
- `ENABLE_MEMORY`
- `ENABLE_SCHEDULED_TASKS`
- `ENABLE_VOICE_MODE`
- `ENABLE_PROJECTS`
- `ENABLE_CUSTOM_ASSISTANTS`
- `ENABLE_CODE_INTERPRETER`

---

# 23. Security, Privacy, dan AI Safety

**Prioritas: [REQUIRED]**

## 23.1 Account Security
- [ ] Secure authentication.
- [ ] Password hashing menggunakan algoritma yang sesuai.
- [ ] Email verification.
- [ ] Session expiration.
- [ ] Session revocation.
- [ ] Login attempt protection.
- [ ] Rate limiting.
- [ ] CSRF protection.
- [ ] XSS protection.
- [ ] SQL injection protection.
- [ ] Secure cookie configuration.
- [ ] Optional multi-factor authentication.
- [ ] Security event logging.

## 23.2 Data Protection
- [ ] HTTPS.
- [ ] Encryption at rest.
- [ ] Encryption in transit.
- [ ] Secure file storage.
- [ ] User data isolation.
- [ ] Access control.
- [ ] Private file permissions.
- [ ] Data export.
- [ ] Data deletion.
- [ ] Backup policy.
- [ ] Data retention policy.
- [ ] Secret management.
- [ ] API key protection.
- [ ] Jangan mengirim credential rahasia ke frontend.

## 23.3 AI Safety
- [ ] Input moderation.
- [ ] Output moderation.
- [ ] Prompt injection defense.
- [ ] Malicious file handling.
- [ ] URL safety checks.
- [ ] Untrusted content isolation.
- [ ] Tool permission validation.
- [ ] Prevent cross-user data leakage.
- [ ] Prevent unauthorized tool execution.
- [ ] AI refusal handling.
- [ ] Sensitive data protection.
- [ ] Abuse detection.
- [ ] Usage anomaly detection.
- [ ] Validasi output terstruktur sebelum dipakai sistem.

## 23.4 Scheduled Task Safety
- [ ] Task ownership validation.
- [ ] Permission checks at execution time.
- [ ] Task execution limits.
- [ ] Retry limits.
- [ ] Duplicate execution prevention.
- [ ] Cancellation support.
- [ ] Audit trail.
- [ ] User notification for failures.
- [ ] Safe handling of external integrations.
- [ ] Persetujuan pengguna untuk tindakan yang berdampak penting.

---

# 24. UI/UX Micro-features

**Prioritas: [RECOMMENDED]**

## 24.1 Composer
- [ ] Auto-resize textarea.
- [ ] Drag-and-drop attachment.
- [x] Paste image dari clipboard.
- [x] Attachment preview.
- [ ] Prompt history.
- [ ] Prompt templates.
- [ ] Keyboard shortcuts.
- [ ] Character/token counter bila berguna.
- [ ] Tombol stop dan send yang sesuai status.
- [ ] Tool selector.
- [ ] Model selector.
- [ ] Voice input.

## 24.2 Chat Rendering
- [ ] Message actions menu.
- [ ] Code block copy.
- [ ] Syntax highlighting.
- [ ] Table rendering.
- [ ] Math formula rendering.
- [ ] Mermaid diagram rendering.
- [ ] Link preview.
- [ ] Citation preview.
- [ ] Collapsible long answers.
- [ ] Collapsible tool execution details.
- [ ] Thinking/progress indicator bila digunakan.
- [ ] Search source indicator.
- [x] Download generated artifacts.

## 24.3 Navigation
- [ ] Responsive sidebar.
- [ ] Mobile drawer.
- [ ] Command palette.
- [ ] Context menu.
- [ ] Empty state suggestions.
- [ ] Error state.
- [ ] Offline indicator.
- [ ] Loading skeleton.

## 24.4 Settings dan General UI
- [ ] Unsaved change indicator.
- [ ] Reset to default.
- [ ] Toast notifications.
- [ ] Confirmation dialog.
- [ ] Undo delete bila memungkinkan.
- [ ] Responsive layout.
- [ ] PWA support.
- [ ] Accessibility support.

## 24.5 Rekomendasi Composer
- [x] Tombol `+` untuk upload file, gambar, dan memilih tools.
- [ ] Input prompt.
- [ ] Model selector di dekat input atau header.
- [ ] Voice input.
- [ ] Send/Stop button.
- [x] Indikator mode aktif seperti Temporary Chat, Web Search, atau Deep Research.

Jangan tampilkan seluruh tombol sekaligus. Letakkan fitur sekunder di menu `+` agar area input tetap sederhana.

---

# 25. Developer API dan Extensibility

**Prioritas: [ADVANCED]**

- [ ] Public API.
- [ ] API key management.
- [ ] API key revocation.
- [ ] API usage dashboard.
- [ ] API rate limiting.
- [ ] REST API.
- [ ] Streaming API.
- [ ] Webhook.
- [ ] Tool/function calling.
- [ ] Custom tool registration.
- [ ] Model provider adapter.
- [ ] Custom system instructions.
- [ ] SDK.
- [ ] API documentation.
- [ ] API playground.
- [ ] Request logs.
- [ ] Error logs.
- [ ] API versioning.
- [ ] Usage quotas.
- [ ] Developer account.

Contoh ekstensi: pengembang dapat mendaftarkan custom tool seperti `get_weather`, `get_stock_data`, atau `search_database`, lalu memberi model akses untuk memanggil tool tersebut sesuai permission.

---

# 26. Rekomendasi Struktur Navigasi Website

Berikut contoh susunan navigasi untuk AI Workspace.

## 26.1 Sidebar / Main Navigation
- [ ] New Chat.
- [ ] Search Chats.
- [ ] Projects.
- [ ] My Assistants.
- [ ] Scheduled Tasks.
- [ ] Image Library.
- [ ] Files & Documents.
- [ ] Activity Center.

## 26.2 Chat History Navigation
- [ ] Pinned Chats.
- [ ] Recent Chats.
- [ ] Archived Chats.
- [ ] Recently Deleted/Trash, bila tersedia.

## 26.3 Account Navigation
- [ ] Memory.
- [ ] Settings.
- [ ] Subscription & Usage.
- [ ] Help & Feedback.

## 26.4 Halaman Utama
| Halaman | Konten |
|---|---|
| Home | Welcome, prompt suggestions, quick tools, recent chats |
| Chat | Percakapan AI dan tools |
| Projects | Project dan workspace |
| Scheduled | Daftar task terjadwal |
| Images | Gambar hasil generasi |
| Assistants | Custom AI assistants |
| Memory | Informasi yang disimpan AI |
| Activity | Riwayat aktivitas |
| Settings | Pengaturan akun dan aplikasi |
| Admin | Pengaturan sistem dan monitoring |

---

# 27. Roadmap Pengembangan

Gunakan checklist berikut untuk melacak tahap implementasi. Urutan bisa disesuaikan dengan tech stack, budget, dan layanan AI yang tersedia.

## Phase 1 — Core Chatbot
**Prioritas: tertinggi**
- [ ] Chat history dan conversation management.
- [ ] Streaming, regenerate, edit, dan stop response.
- [ ] Multiple AI models.
- [ ] Temporary Chat.
- [ ] Upload gambar dan dokumen.
- [ ] Markdown dan code rendering.
- [ ] Authentication dan account settings.
- [ ] Search chat history.
- [ ] Error handling dan rate limiting.

## Phase 2 — Advanced AI
**Prioritas: tinggi**
- [x] Web Search dan citations.
- [x] Deep Research.
- [x] Image Generation.
- [x] Image Understanding.
- [ ] Memory system.
- [ ] Voice input dan output.
- [ ] Data Analysis.
- [ ] Canvas/document editor.
- [ ] Custom AI Assistant.

## Phase 3 — Productivity
**Prioritas: menengah**
- [ ] Scheduled Tasks.
- [ ] Reminders dan Notifications.
- [ ] Projects dan Workspace.
- [ ] File Library.
- [ ] Sharing dan Export.
- [ ] AI Agent.
- [ ] Code Interpreter.
- [x] Image Library.
- [ ] Activity Center.

## Phase 4 — Platform dan Ecosystem
**Prioritas: lanjutan**
- [ ] External Integrations.
- [ ] Public API dan SDK.
- [ ] Assistant Marketplace.
- [ ] Team Collaboration.
- [ ] Subscription dan Billing.
- [ ] Admin Dashboard.
- [ ] Advanced Analytics.
- [ ] Feature Flags.
- [ ] Enterprise Controls.

---

# 28. Rekomendasi Struktur Database

Struktur berikut adalah gambaran entitas/tabel yang dapat disesuaikan dengan SQL, NoSQL, atau pendekatan hybrid.

| Tabel/Collection | Kegunaan |
|---|---|
| `users` | Data akun pengguna |
| `user_settings` | Preferensi pengguna |
| `user_sessions` | Session dan perangkat |
| `conversations` | Metadata percakapan |
| `messages` | Pesan pengguna dan AI |
| `message_attachments` | File dan gambar di pesan |
| `conversation_shares` | Link sharing |
| `archived_conversations` | Percakapan arsip, bila dipisah |
| `user_memories` | Memori pengguna |
| `projects` | Project dan workspace |
| `project_members` | Akses anggota project |
| `project_files` | File milik project |
| `assistants` | Custom AI assistants |
| `assistant_tools` | Tools yang diizinkan assistant |
| `scheduled_tasks` | Konfigurasi tugas terjadwal |
| `task_executions` | Riwayat eksekusi task |
| `notifications` | Notifikasi pengguna |
| `generated_images` | Hasil image generation |
| `uploaded_files` | Metadata file pengguna |
| `knowledge_bases` | Knowledge base RAG |
| `knowledge_documents` | Dokumen knowledge base |
| `api_providers` | Konfigurasi provider |
| `ai_models` | Daftar model |
| `usage_logs` | Pemakaian token dan tools |
| `subscriptions` | Paket berlangganan |
| `payments` | Riwayat pembayaran |
| `feedback` | Feedback pengguna |
| `audit_logs` | Catatan aktivitas keamanan |

## 28.1 Catatan Database untuk Temporary Chat
- Jangan hanya mengandalkan `is_temporary = true` tanpa aturan penyimpanan tambahan.
- Pisahkan kebijakan retensi dan penghapusan dari chat reguler.
- Atur apakah data masuk ke pencarian history.
- Atur apakah data boleh dipakai untuk memory atau personalisasi.
- Atur retensi dan penghapusan lampiran.
- Pastikan temporary session tidak dapat diakses pengguna lain.

## 28.2 Catatan Database untuk Scheduled Tasks
- Pisahkan konfigurasi task dari hasil eksekusinya.
- Satu task berulang dapat memiliki banyak execution records.
- Simpan waktu eksekusi dalam format yang konsisten dan catat timezone pengguna.
- Simpan status, hasil, error, retry count, dan waktu mulai/selesai.
- Gunakan idempotency key atau mekanisme setara untuk mencegah eksekusi duplikat.

---

# 29. Top 15 Fitur yang Paling Direkomendasikan

Jika ingin menentukan fitur dengan dampak paling terasa bagi pengguna, prioritaskan daftar ini:

1. **Temporary Chat** — sesi sementara yang terpisah dari chat history dan memory.
2. **Scheduled Tasks** — AI dapat menjalankan tugas sekali atau berulang.
3. **Image Generation** — membuat gambar langsung dari prompt.
4. **Image Editing** — memodifikasi gambar menggunakan instruksi.
5. **Web Search** — jawaban dengan sumber dan sitasi.
6. **Deep Research** — riset multi-langkah dan laporan.
7. **AI Memory** — mengingat konteks pengguna yang diizinkan.
8. **Custom Assistants** — membuat AI dengan instruksi dan tools sendiri.
9. **Projects** — menggabungkan percakapan dan dokumen berdasarkan proyek.
10. **Voice Mode** — percakapan menggunakan suara.
11. **Canvas** — editor dokumen dan kode terintegrasi.
12. **Data Analysis** — analisis spreadsheet dan visualisasi.
13. **File Library** — mengelola dan menggunakan kembali dokumen.
14. **Branch Conversation** — mencoba alternatif dari percakapan yang sama.
15. **Activity Center** — melihat aktivitas tools, task, dan hasil AI.

---

# 30. Rekomendasi Arsitektur Modular

Contoh pembagian modul tingkat tinggi:

```text
AI CHATBOT PLATFORM
│
├── Authentication
│   ├── Login / Register
│   ├── Account Management
│   └── Session Management
│
├── Conversation Engine
│   ├── Chat History
│   ├── Temporary Chat
│   ├── Branch Conversation
│   └── Message Streaming
│
├── AI Gateway
│   ├── Model Providers
│   ├── Model Router
│   ├── Fallback Handler
│   └── Token Management
│
├── AI Tools
│   ├── Web Search
│   ├── Deep Research
│   ├── Image Generation
│   ├── File Analysis
│   ├── Data Analysis
│   ├── Voice
│   └── Code Interpreter
│
├── Productivity
│   ├── Scheduled Tasks
│   ├── Memory
│   ├── Projects
│   ├── Assistants
│   ├── Canvas
│   └── Notifications
│
├── Storage
│   ├── Conversation Storage
│   ├── File Storage
│   ├── Image Storage
│   └── Knowledge Base
│
├── Account System
│   ├── Usage
│   ├── Subscription
│   └── Billing
│
└── Administration
    ├── User Management
    ├── Provider Management
    ├── Monitoring
    ├── Audit Logs
    └── Feature Flags
```

Setiap modul sebaiknya memiliki API, permission, logging, dan batas tanggung jawab yang jelas. Dengan arsitektur modular, penambahan image generation atau scheduled tasks tidak perlu mengubah seluruh conversation engine.

31. Prinsip Implementasi Penting
1. Jangan tampilkan fitur yang belum benar-benar berfungsi. Frontend harus mencerminkan kemampuan backend dan provider aktif.
2. Gunakan capability registry. Simpan informasi model mana yang mendukung vision, image generation, audio, file input, web search, dan tools lainnya.
3. Pisahkan chat history, memory, dan temporary session. Ketiganya memiliki tujuan dan kebijakan retensi yang berbeda.
4. Jalankan scheduled tasks di server. Gunakan scheduler, queue/worker, database, execution logs, retry, dan notifikasi.
5. Isolasi file dan data berdasarkan pemilik. Setiap akses file, chat, project, dan memory harus memeriksa ownership serta permission.
6. Amankan API key. Credential provider disimpan di backend/secret manager, bukan di browser.
7. Isolasi code interpreter. Eksekusi kode harus berada di sandbox dengan resource limits.
8. Gunakan human approval untuk tindakan penting. Agent tidak boleh bebas melakukan tindakan eksternal yang sensitif tanpa otorisasi.
9. Sediakan observability. Catat error, latency, usage, task execution, dan status provider tanpa membocorkan data sensitif.
10. Rancang retensi dan penghapusan data sejak awal. Ini lebih mudah daripada menambahkan kebijakan privasi setelah sistem berjalan.
11. Gunakan feature flags. Fitur dapat dirilis bertahap dan dibatasi berdasarkan pengguna atau paket.
12. Bangun aksesibilitas dan responsive UI sejak awal. Jangan menjadikannya pekerjaan tambahan di akhir.

---

Penutup
Target pengembangan yang disarankan bukan sekadar membuat website yang tampilannya mirip chatbot AI lain, melainkan membangun AI Workspace dengan tiga lapisan utama:

1. AI Conversation Engine — percakapan, history, temporary chat, model selector, dan session management.
2. AI Tools — web search, deep research, image generation, file analysis, voice, data analysis, dan code interpreter.
3. AI Productivity Workspace — scheduled tasks, memory, projects, assistants, canvas, integrations, dan activity center.

Mulailah dari fondasi yang stabil, kemudian aktifkan fitur lanjutan secara bertahap sesuai kemampuan provider, infrastruktur, biaya, dan kebutuhan pengguna.
