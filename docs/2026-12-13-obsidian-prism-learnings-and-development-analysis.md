# Analisis Pembelajaran dari Obsidian Prism & Peluang Pengembangan Antigravity Discord Rich Presence

- **Tanggal:** 2026-12-13
- **Referensi Proyek Sumber:** `C:\Chill\Sanbercode\Project\obsidian-prism` (`v1.0.9-beta.2`)
- **Proyek Target:** `antigravity-discord-rich-presence` (`v1.4.0`, pasca-Stage 1–5)
- **Referensi Internal:** [Development Stages](./2026-11-11-development-stages.md) · [Edge Cases & Feature Options](./2026-11-11-edge-cases-and-feature-options.md)

---

## 1. Ringkasan Eksekutif & Perbandingan Arsitektur

`obsidian-prism` adalah plugin Antigravity berskala produksi yang menanamkan standar rekayasa sangat ketat untuk **integrasi native Antigravity (sidecar & plugin manifest), ketahanan background daemon lintas OS, keamanan/privasi defensif, instalasi & upgrade atomik, serta tata kelola kualitas berbasis *automated fitness gates***.

Sementara itu, `antigravity-discord-rich-presence` (`v1.4.0`) telah menyelesaikan Stage 1–5 secara solid—memiliki arsitektur hybrid *dispatcher* (<50ms) + *background daemon*, isolasi multi-workspace, arbitrasi subagent dengan *party metrics* dan TTL reaper, 3-tier *privacy profiles* (`stealth`/`balanced`/`showcase`), deteksi *tech stack* 24 bahasa, *dual buttons*, serta *non-blocking webhook notifier* untuk `/goal`.

Perbandingan arsitektur kedua proyek:

| Dimensi | `obsidian-prism` (`v1.0.9-beta.2`) | `antigravity-discord-rich-presence` (`v1.4.0`) | Kesenjangan / Peluang Adopsi |
| :--- | :--- | :--- | :--- |
| **Integrasi Antigravity** | Native `sidecars/daemon/sidecar.json` + `plugin.json` berlogo + CDP injection untuk UI | `hooks.json` (`SessionStart`..`Stop`) + auto-spawn detached daemon | Adopsi `sidecar.json`, status toggle `config.json`, `plugin.json` lengkap, bundled `SKILL.md`, & UI native (Sidecar Web UI / MCP App) tanpa CDP |
| **Hook & Metadata Konteks** | Mengamati target/frame langsung via CDP & `sidecar_data` | `parseStdin()` di `src/dispatch.ts` baru membaca `event`, `conversationId`, `isSubagent`, `terminationReason`, `toolCall`, `workspacePaths` | Belum memanfaatkan `modelName`, `error`, `stepIdx`, `invocationNum`, `fullyIdle`, `PLUGIN_ROOT`, dan `PLUGIN_DATA` |
| **Lifecycle & Concurrency Daemon** | `PidLockManager` (`{pid, token, startedAt}`), full shutdown signals (`SIGINT`/`SIGTERM`/`SIGHUP`/`SIGBREAK`), `windowsHide: true`, layered FSM + circuit breaker | Belum ada PID lock (potensi race cold-start), `spawnDaemon()` belum set `windowsHide: true`, hanya `SIGINT`/`SIGTERM`, 1 FSM gabungan | Adopsi PID lock anti-race & anti-PID-reuse, `windowsHide: true`, shutdown signal lengkap, & per-subsystem circuit breaker |
| **Manajemen Konfigurasi** | Single Source of Truth `src/config/schema.cjs` + `fs.watch` (`realpathSync.native`) + canonical SHA-256 `ConfigFingerprintTracker` | Duplikasi parsing/validasi di `src/types.ts` & `src/config.ts`; hanya polling `.agents/discord-rpc.json` tiap 5s; global config butuh restart | Konsolidasi SSOT schema + hot-reload global config via `fs.watch` + SHA-256 fingerprint |
| **Keamanan & Privasi** | Hardened `git` flags (`core.fsmonitor=false`), `sensitive-path-rules.json`, `redact.mjs` (token + `<USER_HOME>`), `net-guard.mjs` (SSRF + atomic symlink-safe `0o600`), 0 AV redlines | `src/git.ts` tanpa hardened flags; `src/sanitizer.ts` sudah bagus tapi belum mencakup direktori `.ssh`/`.aws`/`.gemini`, DB/auth files, AI API keys, & `<USER_HOME>` | Adopsi hardened `git` flags segera, perluas aturan sensitif & redaksi token/path, serta atomic `0o600` file I/O |
| **Observabilitas & Diagnostik** | `DaemonLogger` (`512 KB` rotating, `0o600`, buffered + immediate error flush, exit flush, log redaction) | Hampir semua error daemon/IPC/webhook di-swallow `.catch(() => {})` tanpa log atau CLI diagnostic | Adopsi rotating redacted logger + CLI `--status`, `--doctor`, `--test-webhook` |
| **Distribusi & Upgrade** | `tools/install-plugin.cjs` + `src/platform/install-manifest.cjs` (4-phase atomic upgrade, SHA-256, rollback, `PROTECTED_USER_PATHS`) | Instalasi manual via `git clone`; belum ada upgrade/cleanup aman | Sediakan CLI installer atomik (`npm run install:plugin`) yang melindungi config user |
| **Tata Kelola & Testing** | `AGENTS.md`, `ARCHITECTURE.md`, `docs/adr/`, `bump-version.mjs`, dan `test/gates/` (6 suite 28 fitness gates) | Unit/E2E test (`tests/*.test.ts`) sudah baik, namun belum ada *fitness gates* & version sync otomatis | Adopsi `bump-version.mjs` & `tests/gates/` untuk mencegah regresi keamanan/arsitektur |

**Kesimpulan Utama:** `obsidian-prism` adalah referensi kelas produksi untuk **lifecycle plugin Antigravity, daemon hardening, keamanan lintas OS, atomic deployment, dan fitness gates**. Namun, **mekanisme CDP DOM injection dan shortcut patching-nya tidak boleh disalin** ke proyek Discord RPC ini karena Discord RPC dapat berjalan 100% secara native dan bersih melalui **Hooks + Sidecar + Sidecar Web UI / MCP App**.

---

## 2. Pilar 1: Integrasi Native Plugin Antigravity (Sidecar, UI Panel, Skill, & Hook Contract)

### 2.1 Native Antigravity Sidecar (`sidecars/daemon/sidecar.json`)
- **Pembelajaran dari `obsidian-prism`:** `sidecars/daemon/sidecar.json` mendeklarasikan daemon agar dikelola langsung oleh runtime Antigravity:
  ```json
  {
    "command": "node",
    "args": ["main.mjs"],
    "restart_policy": "always",
    "display_name": "Obsidian Prism Daemon",
    "description": "...",
    "has_web_ui": false
  }
  ```
- **Implementasi di Discord RPC:**
  - Tambahkan `sidecars/daemon/sidecar.json` yang menjalankan `../../bin/daemon.js` (atau wrapper tipis) saat plugin aktif secara global.
  - Tetap pertahankan mekanisme auto-spawn di `src/dispatch.ts` sebagai *fallback* untuk instalasi *project-scoped* (`.agents/plugins/`) atau eksekusi hook CLI mandiri, sehingga kedua mode instalasi berjalan mulus.

### 2.2 Kesadaran Status Toggle Plugin di Host (`isPluginEnabledInHostConfig`)
- **Pembelajaran dari `obsidian-prism`:** `src/daemon/constants.mjs` (`isPluginEnabledInHostConfig`) memantau `~/.gemini/config/config.json` secara **read-only** dengan cache berbasis `statSync` (`mtimeMs:size:ctimeMs`) untuk memeriksa `plugins["<dir>"].enabled === false`.
- **Implementasi di Discord RPC:**
  - Saat pengguna mematikan toggle plugin lewat halaman Customizations Antigravity, daemon dapat mendeteksi perubahan tersebut, langsung memanggil `clearActivity()` di Discord agar status tidak nyangkut (*stale*), lalu berhenti secara *graceful*.
  - **Guardrail penting:** Runtime plugin hanya boleh **membaca** `config.json` secara read-only; jangan pernah memodifikasi `~/.gemini/config/config.json` secara manual dari daemon atau installer agar tidak bentrok dengan state atomic Language Server Antigravity.

### 2.3 Panel Kontrol UI Native Tanpa CDP (Sidecar Aux Pane vs MCP App)
`obsidian-prism` menggunakan CDP karena ia memodifikasi tampilan inti IDE Antigravity. Untuk Discord Rich Presence, Antigravity sudah menyediakan dua jalur UI resmi yang terisolasi dan aman:

1. **Sidecar Web UI (`sidecars/<id>/sidecar.json`)**:
   - Mengaktifkan `"has_web_ui": true` dan mendaftarkan view dengan entrypoint `SIDECAR_UI_ENTRYPOINT_AUX_PANE`.
   - Dapat dibuka langsung dari chat melalui pill `[Discord RPC Panel](sidecar://<plugin-dir>/<sidecar-id>/)` di auxiliary side pane.
2. **MCP App (`mcp_config.json`)**:
   - Mengekspos tool dengan `_meta.ui.resourceUri` (`ui://discord-rpc/panel.html`) dan `com.google.antigravity/ui.entrypoints` (`aux_pane` / `global`), merender satu dokumen HTML self-contained di iframe terisolasi.

**Konsep Fitur "Discord Presence Control Center":**
- **Live Discord Card Preview:** Simulasi kartu Rich Presence real-time (ikon bahasa, teks `details`/`state`, timer, party count, dan tombol).
- **One-Click Privacy Switcher:** Beralih cepat antara `stealth`, `balanced`, dan `showcase` (untuk global atau per-workspace).
- **Webhook & Companion Button Studio:** Form validasi URL Discord Webhook (`https://discord.com/api/webhooks/...`), tombol **Test Webhook**, dan konfigurasi `customButtonLabel` / `customButtonUrl`.
- **Diagnostics & Quick Actions:** Status koneksi Discord (`Connected` / `Reconnecting` / `Offline`), daftar workspace aktif, tombol *Force Reconnect* / *Clear Presence*, serta viewer log ter-sanitasi.

### 2.4 Kelengkapan Manifest `plugin.json` & Bundled Skill (`skills/`)
- **Gap di `plugin.json` saat ini:** Belum memiliki `logo`, `homepage`, dan `suggestedPrompts` (berbeda dengan `obsidian-prism/plugin.json` yang menyertakan `"logo": "assets/logo.svg"`).
- **Pengembangan yang disarankan:**
  - Tambahkan `"logo": "assets/logo.svg"` (ikon vektor persegi kontras tinggi dengan ~10% margin agar tampil tajam di tema terang maupun gelap Antigravity).
  - Tambahkan `"homepage"` dan maksimal 3 `"suggestedPrompts"` untuk kartu UI Customizations / Marketplace, misalnya:
    1. `"Check my Discord Rich Presence daemon status and connection"`
    2. `"Switch Discord RPC privacy profile to stealth for this workspace"`
    3. `"Test my Discord webhook notification setup"`
  - Tambahkan bundled skill `skills/discord-rpc/SKILL.md` agar pengguna dapat mengatur privasi, memeriksa status koneksi, atau mengetes webhook melalui percakapan dengan agent.

### 2.5 Pemanfaatan Penuh Kontrak Hook `stdin` & Env Vars Antigravity
Audit pada `src/dispatch.ts` (`parseStdin`) menunjukkan banyak field resmi dari kontrak hook Antigravity yang belum dimanfaatkan:

| Field Hook / Env Var Antigravity | Status Saat Ini | Peluang Fitur di Discord RPC |
| :--- | :--- | :--- |
| `modelName` (common field) | Belum dibaca | Opsi menampilkan model AI aktif di `largeImageText` atau `details` (khusus profil `showcase` / konfigurasi opt-in) |
| `error` (`PostToolUse` & `Stop`) | Belum dibaca | Deteksi tool error atau turn failure; kirim notifikasi webhook **Task Failed / Interrupted** (embed merah) selain **Task Ready for Review** (embed hijau) |
| `terminationReason` (`MAX_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`, `ERROR`, `USER_CANCELED`) | Baru cek `NO_TOOL_CALL` vs lainnya | Bedakan alasan penghentian pada ringkasan webhook / state UI agar user `/goal` tahu apakah tugas selesai normal, terkena batas token, atau error |
| `stepIdx`, `invocationNum`, `initialNumSteps` | Belum dibaca | Indikator progres turn yang lebih akurat tanpa bergantung penuh pada penghitung manual |
| `fullyIdle`, `continuationActive` | Belum dibaca | Sinkronisasi status subagent/background task saat `Stop` hook terpicu di tengah continuation |
| `PLUGIN_ROOT` & `PLUGIN_DATA` | Belum dibaca | Gunakan `PLUGIN_DATA` (jika tersedia dari host) sebagai lokasi standar penyimpanan log, PID lock, dan state persisten per instalasi |

---

## 3. Pilar 2: Hardening Daemon, Concurrency, & Process Lifecycle

### 3.1 PID Lock & Ownership Verification (`src/daemon/pid-lock.mjs`)
- **Masalah saat ini:** Jika dua hook (mis. `SessionStart` dan `PreInvocation`, atau dua subagent paralel) terpicu dalam jendela <50ms saat cold-start, keduanya bisa melihat `!delivered` dan memanggil `spawnDaemon()` secara bersamaan, menyebabkan race condition pada named pipe / Unix socket.
- **Pembelajaran dari `obsidian-prism`:** `PidLockManager` menulis lock file JSON `{ pid, token, startedAt }` secara atomik (`0o600`), memverifikasi `isPidAlive(pid)`, memvalidasi nama image/command line proses (mencegah salah bunuh proses lain akibat **PID reuse**), dan memverifikasi kepemilikan token.
- **Implementasi di Discord RPC:**
  - Terapkan lock file di `PLUGIN_DATA` atau `~/.gemini/antigravity-discord-rpc.pid`.
  - Pastikan jika dua proses daemon ter-spawn bersamaan, proses kedua segera mendeteksi pemilik lock aktif atau `EADDRINUSE` dan keluar dengan aman tanpa merusak socket daemon aktif.

### 3.2 Perbaikan `spawnDaemon()` di `src/dispatch.ts`
- **Temuan audit:** Pada `src/dispatch.ts:167`, `child_process.spawn(execPath, args, { detached: true, stdio: "ignore", env: childEnv })` belum menyertakan `windowsHide: true` maupun listener `child.on("error", () => {})`.
- **Pembelajaran dari `obsidian-prism` (`src/platform/process-probe.cjs:26-53`):** Selalu set `windowsHide: true` agar Windows tidak memunculkan kilasan jendela konsol saat auto-spawn, dan pasang `child.on("error", () => {})` agar kegagalan spawn tidak melempar unhandled error yang menghentikan proses dispatcher.

### 3.3 Sinyal Graceful Shutdown Lengkap (`DAEMON_SHUTDOWN_SIGNALS`)
- **Temuan audit:** `src/daemon.ts:579-580` hanya mendaftarkan `SIGINT` dan `SIGTERM`.
- **Pembelajaran dari `obsidian-prism` (`src/daemon/pid-lock.mjs:12`):** Daftarkan `["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]` melalui guard idempoten agar saat terminal ditutup atau Windows mengirim `Ctrl+Break` / `SIGHUP`, `daemon.stop()` tetap memanggil `clearActivity()` dan melepas IPC socket dengan bersih.

### 3.4 Hot-Reload Global Config (`fs.watch` + Canonical SHA-256 Fingerprint)
- **Temuan audit:** `src/state.ts:645-663` hanya me-refresh `.agents/discord-rpc.json` (workspace config) setiap 5 detik. Perubahan pada `~/.gemini/antigravity-discord-rpc.json` (global config) **tidak terbaca sampai daemon restart**.
- **Pembelajaran dari `obsidian-prism`:**
  - Gunakan `fs.watch` pada direktori config dengan normalisasi path `fs.realpathSync.native()` (`resolveSafeWatchDir` di `src/daemon/daemon-loop.mjs:29-38`) untuk menghindari bug libuv di Windows Node 24 ketika path mengandung 8.3 short names (seperti `ADMINI~1`).
  - Gunakan `ConfigFingerprintTracker` berbasis SHA-256 canonical JSON (`src/daemon/session-fsm.mjs:295-366`) untuk membandingkan isi config aktual tanpa bergantung pada wall-clock debounce yang rapuh.

### 3.5 Explicit Layered FSM & Per-Subsystem Circuit Breaker (`ADR-005`)
- **Pembelajaran dari `obsidian-prism`:** `src/daemon/session-fsm.mjs` memisahkan state machine menjadi lapisan yang jelas (`HOST_FSM_STATES`, `ENTRY_FSM_STATES`, `CHANNEL_FSM_STATES`) dan menambahkan *circuit breaker* (3 kegagalan beruntun -> cooldown eksponensial 30s–300s).
- **Implementasi di Discord RPC:**
  - Pisahkan *Discord Transport FSM* (`DISCONNECTED` / `CONNECTING` / `CONNECTED` / `BACKOFF`), *Workspace/Session FSM*, dan *Circuit Breaker* untuk:
    1. **Webhook Delivery:** Jika URL webhook gagal berturut-turut (mis. `401`/`404` terhapus atau `429` rate-limit), masuk cooldown agar tidak membuang request di setiap akhir turn.
    2. **Git Probe:** Jika direktori berada di network drive lambat atau repo corrupt (timeout berulang), terapkan cooldown sementara per workspace sebelum menjalankan `execGit` lagi.

### 3.6 Node Compile Cache Berbatas (`compile-cache-guard.mjs`)
- **Pembelajaran dari `obsidian-prism`:** `sidecars/daemon/main.mjs` mengaktifkan `module.enableCompileCache()` **hanya** untuk long-lived daemon (`shouldEnableDaemonCompileCache`), dan menonaktifkannya untuk short-lived CLI (`dispatch.js`) serta test runner agar tidak membanjiri disk dengan file cache sekali pakai.
- **Catatan penerapan:** Jika diadopsi pada `bin/daemon.js`, wajib sertakan pembersihan berbatas (*bounded cleanup*: max files/bytes, anti-symlink guard) seperti `src/daemon/compile-cache-guard.mjs`.

---

## 4. Pilar 3: Keamanan, Privasi, & Anti-AV Hygiene

### 4.1 Hardened Git Execution (Prioritas Tinggi)
- **Temuan audit:** `src/git.ts:17-26` menjalankan `execFile("git", args, ...)` tanpa flag pengaman konfigurasi repo. Jika agent memeriksa repository untrusted yang memiliki konfigurasi `.git/config` atau `core.fsmonitor` berbahaya, eksekusi `git` bisa memicu program eksternal atau traversal submodule.
- **Pembelajaran dari `obsidian-prism` (`src/daemon/fs-atomic.mjs:7-16`):** Selalu sisipkan flag defensif berikut sebelum subcommand Git:
  ```text
  -c protocol.ext.allow=never
  -c submodule.recurse=false
  -c core.fsmonitor=false
  ```

### 4.2 Ekspansi Daftar Path Sensitif & Redaksi Secret (`sensitive-path-rules.json` + `redact.mjs`)
Perbandingan antara `src/sanitizer.ts` dan `obsidian-prism` (`sidecars/daemon/sensitive-path-rules.json` + `sidecars/daemon/redact.mjs`) menunjukkan beberapa celah modern yang perlu ditutup di `src/sanitizer.ts`:

- **Direktori & Prefix Sistem Sensitif:** Saat ini `isSensitiveFilename()` hanya memeriksa *basename*, sehingga path seperti `/home/user/.ssh/config`, `~/.aws/config`, `~/.kube/config`, `~/.gemini/...`, `~/.claude/...`, atau `/etc/shadow` tidak selalu tertangkap jika nama filenya generik (`config`, `data`).
- **Nama File & Ekstensi Sensitif Tambahan:**
  - Auth/AI configs: `mcp_config.json`, `oauth_creds.json`, `google_accounts.json`, `.git-credentials`, `kubeconfig`, `transcript.jsonl`, `transcript_full.jsonl`.
  - Database & vault lokal: `state.vscdb`, `.vscdb`, `.sqlite`, `.sqlite3`, `.db`, `.kdbx`, `.ovpn`.
- **Pola Secret & PII yang Lebih Luas (`redact.mjs`):**
  - Tambahkan masking pola token modern: `sk-...` (OpenAI/Anthropic), `AIza...` (Google API), `xai-...`, `github_pat_...`, serta parameter query sensitif pada URL (`?token=`, `?auth=`, `?signature=`, `?key=`, `?secret=`).
  - Tambahkan `sanitizeHomeDirPaths()` untuk mengganti path home user (`os.homedir()` dalam format `/`, `\`, maupun `\\`) menjadi `<USER_HOME>` sebelum teks keluar ke log diagnostik atau UI.

### 4.3 Atomic File I/O, Symlink Guard, & Permission `0o600`
- **Pembelajaran dari `obsidian-prism` (`src/daemon/fs-atomic.mjs` & `src/security/net-guard.mjs`):** Ketika proyek mulai menulis file di mesin user (log file, PID lock, atau menyimpan config dari UI/CLI/Skill), penulisan wajib menggunakan:
  - `openSync(tmpPath, "wx", 0o600)` + `fsync` + atomic `renameSync` dengan retry backoff (`EBUSY`/`EPERM`/`EACCES` di Windows).
  - Pengecekan `lstatSync` di seluruh segmen direktori dan target file untuk menolak **symlink** dan **hardlink (`nlink > 1`)**.

### 4.4 SSRF / DNS Rebinding Guard & Loopback Security (`src/security/net-guard.mjs`)
- **Pembelajaran dari `obsidian-prism`:**
  - Jika nanti fitur webhook diperluas ke target generik (Slack, Microsoft Teams, ntfy, Discord-compatible proxy, atau custom webhook endpoint), validasi URL statis tidak cukup—wajib lakukan resolusi DNS pre-flight dan tolak IP private/loopback/cloud-metadata (`127.0.0.0/8`, `10.0.0.0/8`, `169.254.169.254`, `fc00::/7`, `fe80::/10`, dll) untuk mencegah serangan **SSRF & DNS Rebinding**.
  - Jika kelak menambahkan local HTTP server untuk Sidecar Web UI, wajib bind strictly ke `127.0.0.1` dan memvalidasi header `Host`, `Origin`, dan `Sec-Fetch-Site`.

### 4.5 Anti-AV & Host Compliance Redlines (`ADR-003`)
- Pertahankan prinsip yang sudah selaras dengan `obsidian-prism`:
  - **0** PowerShell tersembunyi (`-WindowStyle Hidden`, `-EncodedCommand`), **0** WMI (`Win32_Process`/`Get-CimInstance`), **0** `Add-Type`, **0** `WScript.Shell`.
  - **0** manipulasi atau pembacaan paksa terhadap `app.asar`, `state.vscdb`, maupun live `conversations/*.db`.

---

## 5. Pilar 4: Observabilitas, Structured Logging, & CLI Diagnostics

### 5.1 Rotating Redacted `DaemonLogger` (`src/daemon/logger.mjs`)
- **Gap saat ini:** Hampir seluruh error koneksi Discord RPC, kegagalan parsing config, maupun kegagalan delivery webhook di `src/daemon.ts`, `src/ipc.ts`, dan `src/webhook.ts` ditangani dengan `catch {}` senyap. Pengguna kesulitan melacak mengapa status Discord tidak muncul atau webhook tidak terkirim.
- **Pembelajaran dari `obsidian-prism`:** Implementasikan logger ringan zero-dependency dengan karakteristik:
  - File log berizin `0o600` di `PLUGIN_DATA/daemon.log` (atau `~/.gemini/antigravity-discord-rpc.log`).
  - **Rotasi otomatis** saat mencapai batas ukuran (mis. `512 KB` dengan 1 file cadangan `.1`).
  - **Buffered async flush** (menghindari I/O blocking di hot path) + **sync immediate flush** untuk pesan `[boot]`, `error`, dan `process.once("exit")`.
  - **Mandatory redaction:** Setiap baris log wajib melewati `sanitizeLogLine()` (termasuk masking webhook token, Git URL credentials, dan `<USER_HOME>`).

### 5.2 CLI Diagnostics (`--status`, `--doctor`, `--test-webhook`)
Tambahkan subcommand ringan pada `bin/dispatch.js` (atau `bin/cli.js`) untuk mempermudah debugging mandiri dan integrasi dengan Skill:
- `--status`: Menguji IPC socket (`probeSocketActive` / query status ke daemon), menampilkan state aktif, workspace, dan status koneksi Discord.
- `--doctor`: Memeriksa versi Node, keberadaan pipe `discord-ipc-0..9` (mendeteksi Discord Stable/PTB/Canary), validitas JSON config global/workspace, status daemon, dan menampilkan *effective config* tersanitasi.
- `--test-webhook`: Mengirim payload uji coba singkat melalui `sendTaskCompletedWebhook()` dan melaporkan status HTTP tanpa mencetak token webhook.

---

## 6. Pilar 5: Config SSOT, Installer Atomik, & Evaluasi Zero-Dependency

### 6.1 Declarative Config Schema SSOT (`src/config/schema.cjs`)
- **Gap saat ini:** Definisi field konfigurasi, tipe data, nilai default, dan validasi tersebar di beberapa tempat: `DEFAULT_CONFIG` & `loadConfigFromEnv()` di `src/types.ts`, serta `loadConfigFile()`, `parseConfigOverridesFromEnv()`, dan `WORKSPACE_OVERRIDE_KEYS` di `src/config.ts`.
- **Pembelajaran dari `obsidian-prism`:** Gunakan satu objek deklaratif `CONFIG_SCHEMA` sebagai *Single Source of Truth* yang secara otomatis menurunkan:
  1. `DEFAULT_CONFIG` dan validasi runtime (untuk file JSON, env vars, dan input UI).
  2. Scope izin per key (`daemonOnly`, `globalOnly`, `workspaceAllowed`) agar key sensitif seperti `webhookUrl` tetap aman dari workspace repo.
  3. Generator otomatis untuk `config.example.json` dan metadata form untuk UI Control Panel di masa depan.

### 6.2 One-Command Installer & 4-Phase Atomic Upgrade (`tools/install-plugin.cjs` & `src/platform/install-manifest.cjs`)
- **Gap saat ini:** Instalasi & update masih mengandalkan `git clone` / `git pull` manual di folder plugin, dan belum memiliki daftar file usang (`obsoletePaths`) maupun proteksi eksplisit atas file milik pengguna.
- **Pembelajaran dari `obsidian-prism`:** Sediakan skrip `npm run install:plugin` (mendukung `--global` ke `~/.gemini/config/plugins/` dan `--workspace` ke `.agents/plugins/`) dengan alur atomik 4 tahap:
  1. Stage ke `.staging-*` dan verifikasi integritas `SHA-256`.
  2. Snapshot file lama ke `.rollback-*` sebelum replace.
  3. Replace dengan retry backoff untuk Windows lock (`EBUSY`/`EPERM`/`EACCES`), plus rollback otomatis jika gagal.
  4. Lindungi aset/config pengguna secara eksplisit (`PROTECTED_USER_PATHS`), dan bersihkan artefak lama yang sudah pensiun (`obsoletePaths`).

### 6.3 Evaluasi Trade-Off Zero Runtime Dependencies (`ADR-001`)
`obsidian-prism` menjaga **0 runtime npm dependencies** (`dependencies: {}`). Saat ini `antigravity-discord-rich-presence` hanya memiliki 1 runtime dependency: `@xhayper/discord-rpc` (`^1.2.0`), yang di-bundle ke `bin/daemon.js` oleh `esbuild`.

- **Kelebihan migrasi ke Native `node:net` Discord IPC Client (~150–200 baris framing 8-byte header `[op: u32le, len: u32le]` + JSON):**
  - Menghilangkan 100% risiko rantai pasok (*supply-chain*) runtime dan memperkecil ukuran bundle `bin/daemon.js`.
  - Kendali penuh atas scanning multi-client `discord-ipc-0` s/d `discord-ipc-9` (menutup Edge Case #4 untuk pengguna yang menjalankan Discord PTB/Canary bersamaan dengan Stable).
  - Kendali penuh atas timeout handshake dan cleanup socket saat OS sleep/wake.
- **Risiko / Kontra:**
  - Harus merawat sendiri implementasi protokol framing Discord IPC (handshake `OP_HANDSHAKE = 0`, frame `OP_FRAME = 1`, `SET_ACTIVITY`, ping/pong, close codes).
- **Rekomendasi:** Pertahankan `@xhayper/discord-rpc` pada fase `v1.5.x–v1.6.x` karena sudah stabil dan teruji; jadwalkan riset dan migrasi ke native `node:net` IPC client sebagai opsi di `v2.0.0`.

---

## 7. Pilar 6: Engineering Governance, Version SSOT, & Automated Fitness Gates

### 7.1 Version Single Source of Truth (`scripts/bump-version.mjs`)
- **Pembelajaran dari `obsidian-prism`:** `package.json#version` adalah satu-satunya sumber kebenaran versi. Skrip `bump-version.mjs` menyinkronkan versi ke `plugin.json`, badge/dokumentasi, dan memeriksa higienitas `CHANGELOG.md` (termasuk deteksi Setext heading `---` yang menempel langsung di bawah teks).
- **Implementasi di Discord RPC:** Tambahkan `scripts/bump-version.mjs` dan script npm `version:check` agar versi `package.json` dan `plugin.json` tidak pernah berbeda saat rilis.

### 7.2 Automated Fitness Gates (`tests/gates/`)
Selain test fungsional di `tests/*.test.ts`, adopsi pola *fitness gates* dari `obsidian-prism/test/gates/` yang dijalankan cepat di CI:

| Gate Test yang Disarankan | Aturan yang Dijaga |
| :--- | :--- |
| `tests/gates/architecture-fitness.test.ts` | 0 circular dependencies di `src/`; konsistensi `CONFIG_SCHEMA` vs `config.example.json`; validasi struktur `hooks.json` (tidak ada duplikasi grup hook) & `plugin.json` (field valid sesuai kontrak Antigravity). |
| `tests/gates/bundle-budget.test.ts` | Memastikan `bin/dispatch.js` dan `bin/daemon.js` tidak stale terhadap `src/` dan tetap berada di bawah anggaran ukuran (menjaga cold-start dispatcher tetap `< 50ms`). |
| `tests/gates/security-redteam.test.ts` | Memastikan semua `execGit` menyertakan `-c core.fsmonitor=false` dan `-c protocol.ext.allow=never`; memastikan `spawnDaemon` memakai `windowsHide: true`; 0 AV redlines (PowerShell hidden, WMI, `Add-Type`); 0 akses ke `state.vscdb` / `conversations/*.db`; validasi SSRF/webhook URL. |
| `tests/gates/repo-hygiene.test.ts` | Sinkronisasi versi `package.json#version === plugin.json#version`; UTF-8 tanpa BOM + LF line endings; validasi semua relative markdown links di `README.md` & `docs/`. |

### 7.3 Kontrak Engineering (`AGENTS.md` & `docs/adr/`)
Adopsi dokumen ringkas `AGENTS.md` (aturan kerja agent, verifikasi build + test + gates, batasan privasi/keamanan) dan folder `docs/adr/` untuk mencatat keputusan arsitektural penting (misal alasan hybrid dispatcher+daemon, batasan 0 akses DB host, dan keputusan protokol Discord IPC).

---

## 8. Pilar 7: Apa yang TIDAK Perlu Diadopsi (Non-Goals & Anti-Patterns)

Tidak semua kompleksitas `obsidian-prism` relevan untuk `antigravity-discord-rich-presence`. Hal-hal berikut **tidak** perlu diadopsi agar proyek tetap ramping dan mudah dirawat:

1. **CDP Injection & Shortcut Patching (`cdp.js`, `win-lnk.cjs`, macOS Wrapper App):**
   - `obsidian-prism` memerlukan `--remote-debugging-port` karena memodifikasi DOM UI utama Antigravity. Discord RPC tidak perlu menyentuh DOM Antigravity sama sekali; UI kontrol cukup lewat **Sidecar Web UI** atau **MCP App** native.
2. **Native C# / Swift Installer (`installer/`):**
   - Terlalu berat untuk plugin Discord RPC dan membawa beban *code signing* PE/macOS. Node.js CLI installer (`npm run install:plugin`) + distribusi via repo/Marketplace sudah memadai.
3. **Host SQLite / `state.vscdb` / Live `conversations/*.db`:**
   - Pertahankan isolasi fisik 100% seperti `obsidian-prism` (`ADR-002`): jangan pernah membaca database internal host untuk mengekstrak konteks percakapan.
4. **Over-engineering 9-Locale i18n di Core Dispatcher/Daemon:**
   - Saat ini status Discord RPC berbahasa Inggris ringkas dan universal. Dukungan multi-bahasa penuh baru relevan jika UI Control Panel (`v2.0.0`) sudah dirilis.

---

## 9. Matriks Prioritas & Roadmap Pengembangan (`v1.5.0` → `v2.0.0`)

### 9.1 Matriks Prioritas

| Inisiatif | Sumber Referensi di `obsidian-prism` | Dampak | Effort | Target Versi |
| :--- | :--- | :---: | :---: | :---: |
| Hardened `git` flags (`core.fsmonitor=false`, dll.) | `src/daemon/fs-atomic.mjs` | Tinggi (Keamanan) | Sangat Kecil | `v1.5.0` |
| `windowsHide: true` & error handler di `spawnDaemon()` | `src/platform/process-probe.cjs` | Tinggi (UX Windows) | Sangat Kecil | `v1.5.0` |
| Shutdown signals lengkap (`SIGHUP`, `SIGBREAK`) | `src/daemon/pid-lock.mjs` | Sedang (Stabilitas) | Sangat Kecil | `v1.5.0` |
| Ekspansi `sanitizer.ts` (direktori sensitif, DB/auth files, token & `<USER_HOME>`) | `sensitive-path-rules.json`, `redact.mjs` | Tinggi (Privasi) | Kecil | `v1.5.0` |
| `PidLockManager` anti-race cold-start | `src/daemon/pid-lock.mjs` | Tinggi (Reliabilitas) | Sedang | `v1.5.0` |
| Rotating redacted `DaemonLogger` (`0o600`) | `src/daemon/logger.mjs` | Tinggi (Observabilitas) | Sedang | `v1.5.0` |
| Parse full hook `stdin` (`modelName`, `error`, `PLUGIN_DATA`) + Failure Webhook | Kontrak `hooks.json` Antigravity | Tinggi (Fungsionalitas) | Sedang | `v1.5.0` |
| Config Schema SSOT + Global Config Hot-Reload (`fs.watch` + SHA-256) | `src/config/schema.cjs`, `session-fsm.mjs`, `daemon-loop.mjs` | Tinggi (DX & Konsistensi) | Sedang | `v1.5.0` |
| Native `sidecars/daemon/sidecar.json` + read-only `isPluginEnabledInHostConfig` | `sidecars/daemon/sidecar.json`, `constants.mjs` | Tinggi (Integrasi Native) | Sedang | `v1.6.0` |
| Lengkapi `plugin.json` (`logo`, `suggestedPrompts`, `homepage`) + Skill `SKILL.md` | `plugin.json` + skill platform | Tinggi (Marketplace Ready) | Kecil | `v1.6.0` |
| CLI Diagnostics (`--status`, `--doctor`, `--test-webhook`) | Pola CLI daemon & `redact.mjs` | Tinggi (Supportability) | Sedang | `v1.6.0` |
| Atomic Installer (`install-plugin.cjs`), `bump-version.mjs`, & `tests/gates/` | `tools/install-plugin.cjs`, `install-manifest.cjs`, `test/gates/` | Tinggi (Tata Kelola) | Sedang–Besar | `v1.6.0` |
| **Discord Presence Control Center** (Sidecar Aux Pane UI / MCP App) | Konsep panel kontrol + native UI plugin | Sangat Tinggi (UX) | Besar | `v2.0.0` |
| Evaluasi Native Zero-Dep Discord IPC (`discord-ipc-0..9`) & Custom Webhooks + SSRF Guard | `ADR-001`, `src/security/net-guard.mjs` | Sedang–Tinggi | Besar | `v2.0.0` |

### 9.2 Rencana Bertahap

#### Phase A (`v1.5.0` — Security, Reliability, & Hook Parity Hardening)
Fokus menutup seluruh celah keamanan, race condition, observabilitas, dan sinkronisasi konfigurasi tanpa mengubah format instalasi:
1. Tambahkan hardened Git flags pada `src/git.ts`, `windowsHide: true` + `error` listener pada `src/dispatch.ts`, dan `SIGHUP`/`SIGBREAK` pada `src/daemon.ts`.
2. Perluas `src/sanitizer.ts` mengikuti cakupan `sensitive-path-rules.json` dan `redact.mjs` (direktori `.ssh`/`.aws`/`.gemini`, file auth/DB, token `sk-`/`AIza`/`github_pat_`, query URL, `<USER_HOME>`).
3. Implementasikan PID lock atomik (`0o600`), rotating redacted `DaemonLogger`, dan per-subsystem circuit breaker (Webhook & Git probe).
4. Perbarui `parseStdin()` untuk menangkap `modelName`, `error`, `stepIdx`, `fullyIdle`, serta `PLUGIN_DATA` / `PLUGIN_ROOT`, termasuk dukungan notifikasi webhook untuk turn yang gagal/terhenti karena error.
5. Konsolidasikan schema config ke SSOT tunggal dan tambahkan hot-reload global config via `fs.watch` (`realpathSync.native`) + canonical SHA-256 `ConfigFingerprintTracker`.

#### Phase B (`v1.6.0` — Native Antigravity Plugin Experience & Engineering Governance)
Fokus menjadikan repositori ini plugin Antigravity berstandar penuh dan mudah dirawat:
1. Tambahkan `sidecars/daemon/sidecar.json` dan deteksi read-only `isPluginEnabledInHostConfig` di daemon agar mematuhi toggle plugin di Customizations UI.
2. Lengkapi `plugin.json` dengan `assets/logo.svg`, `homepage`, dan 3 `suggestedPrompts`, serta tambahkan bundled skill `skills/discord-rpc/SKILL.md`.
3. Tambahkan CLI diagnostics (`--status`, `--doctor`, `--test-webhook`).
4. Tambahkan `tools/install-plugin.cjs` (atomic upgrade + `PROTECTED_USER_PATHS`), `scripts/bump-version.mjs`, `AGENTS.md`, `docs/adr/`, dan `tests/gates/` (`architecture-fitness`, `bundle-budget`, `security-redteam`, `repo-hygiene`).

#### Phase C (`v2.0.0` — Visual Control Center & Zero-Dependency Core)
Fokus pada pengalaman visual terintegrasi dan independensi jangka panjang:
1. Bangun **Discord Presence Control Center** sebagai Sidecar Web UI (`has_web_ui: true`, `SIDECAR_UI_ENTRYPOINT_AUX_PANE`) atau MCP App (`ui://`) lengkap dengan live preview, privacy toggle, editor custom button/webhook, dan log diagnostik.
2. Evaluasi migrasi `@xhayper/discord-rpc` ke native zero-dep `node:net` Discord IPC client dengan dukungan multi-pipe scanning `discord-ipc-0..9` (Stable/PTB/Canary).
3. Jika menambahkan dukungan custom webhook non-Discord (Slack, Teams, ntfy), wajib integrasikan `net-guard` (SSRF + DNS Rebinding protection) dan strict loopback binding (`127.0.0.1`).
