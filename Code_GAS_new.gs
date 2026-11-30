/**
 * ============================================================
 *  SENTRA HUB – Google Apps Script backend (anti-CORS)
 * ============================================================
 *  CARA PASANG
 *  1. Buat Google Spreadsheet baru (atau impor sentra_dummy.xlsx).
 *  2. Menu Extensions > Apps Script, hapus isi default, tempel seluruh kode ini.
 *  3. Pilih fungsi `seedDummy` > Run (izinkan akses) -> sheet + data dummy terbentuk.
 *     (Lewati langkah ini jika sudah impor xlsx. Sheet kosong otomatis dibuat saat dipakai.)
 *  4. Deploy > New deployment > jenis "Web app"
 *       Execute as : Me
 *       Who has access : Anyone
 *     Salin URL berakhiran /exec, tempel ke GAS_URL di file api.js.
 *  5. Setiap mengubah kode: Deploy > Manage deployments > Edit > New version.
 *
 *  KENAPA ANTI-CORS?
 *  - doGet/doPost mengembalikan ContentService JSON (Apps Script menambahkan
 *    header CORS terbuka untuk Web App "Anyone").
 *  - Frontend mengirim POST TANPA header Content-Type (jadi text/plain),
 *    sehingga browser tidak melakukan preflight OPTIONS (yang tidak didukung GAS).
 *  - Body dibaca dari e.postData.contents lalu di-JSON.parse.
 */

const SHEETS = {
  Sentra:        ['id', 'nama_sentra', 'divisi', 'region', 'kota', 'updated_at'],
  Kelolaan:      ['id_sentra', 'nama_sentra', 'nama_bank', 'bisnis', 'jumlah_kelolaan'],
  Personil:      ['id_sentra', 'nama_sentra', 'driver', 'custody_restock', 'custody_flm', 'custody_driver', 'admin', 'manager', 'asmen', 'total_pegawai'],
  Infrastruktur: ['id_sentra', 'nama_sentra', 'mobil_cr_flm', 'mobil-cit', 'mesin_hitung', 'mesin_sortir'],
  ProfilCOU:     ['id_sentra', 'nama_sentra', 'alamat', 'gambar_url', 'gambar_id', 'updated_at']
};
const DIVISI = ['Opr 1', 'Opr 2'];
function normDivisi_(v) { const m = /opr\W*(\d)/i.exec(String(v || '')); return m ? 'OPR-' + m[1] : ''; }
const BISNIS = ['CR & FLM', 'CIT', 'SLM'];

/* ---------------- LOGIN (sheet "users": kolom user & password) ----------------
   - Spreadsheet user = USERS_SS_ID (bisa berbeda dari spreadsheet data).
   - Login benar -> dibuat token acak, disimpan di CacheService (maks 6 jam).
   - Semua aksi baca/tulis data WAJIB membawa token ini.
   - 5x salah berturut-turut untuk user yang sama -> dikunci 5 menit. */
const USERS_SS_ID = '1NnCNC1nbjJ0b6-JsnCs2cWAUHW3v43oNViTJRg9PfCg';   // OPERASIONAL-HUB 2026 (sheet users ada di spreadsheet yang sama dengan data)
const USERS_SHEET = 'users';
const SESSION_TTL = 21600;   // detik (6 jam = batas maksimal CacheService)
const MAX_FAIL = 5;
const LOCK_SECONDS = 300;

/* Jalankan SEKALI dari editor (Run) untuk memberi izin akses ke spreadsheet users. */
function authSetup() {
  const sh = usersSheet_();
  Logger.log('Sheet users OK, jumlah baris: ' + sh.getLastRow());
}

function usersSheet_() {
  const ss = SpreadsheetApp.openById(USERS_SS_ID);
  const want = USERS_SHEET.toLowerCase();
  const sh = ss.getSheets().filter(function (s) { return s.getName().trim().toLowerCase() === want; })[0];
  if (!sh) throw new Error('Sheet "' + USERS_SHEET + '" tidak ditemukan');
  return sh;
}

function authError_() {
  const e = new Error('Sesi berakhir, silakan login kembali');
  e.code = 'AUTH';
  return e;
}

function requireAuth_(token) {
  token = String(token || '');
  if (!token || !CacheService.getScriptCache().get('sess_' + token)) throw authError_();
}

function login_(b) {
  const user = String(b.user || '').trim();
  const pass = String(b.password || '').trim();
  if (!user || !pass) return { ok: false, error: 'Isi user dan password' };

  const cache = CacheService.getScriptCache();
  const fkey = 'fail_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, user.toLowerCase()));
  const fails = Number(cache.get(fkey) || 0);
  if (fails >= MAX_FAIL) return { ok: false, error: 'Terlalu banyak percobaan salah. Coba lagi dalam 5 menit.' };

  const vals = usersSheet_().getDataRange().getValues();
  const head = (vals[0] || []).map(function (h) { return String(h).trim().toLowerCase(); });
  const iu = head.indexOf('user'), ip = head.indexOf('password');
  if (iu < 0 || ip < 0) throw new Error('Sheet users harus punya kolom "user" dan "password"');

  let found = null;
  for (let i = 1; i < vals.length; i++) {
    const u = String(vals[i][iu]).trim();
    const p = String(vals[i][ip]).trim();
    if (u && p && u.toLowerCase() === user.toLowerCase() && p === pass) { found = u; break; }
  }
  if (!found) {
    cache.put(fkey, String(fails + 1), LOCK_SECONDS);
    return { ok: false, error: 'User atau password salah' };
  }
  cache.remove(fkey);
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  cache.put('sess_' + token, found, SESSION_TTL);
  return { ok: true, token: token, user: found, ttl: SESSION_TTL };
}

function logout_(b) {
  const t = String(b.token || '');
  if (t) CacheService.getScriptCache().remove('sess_' + t);
  return { ok: true };
}

function errJson_(err) {
  const o = { ok: false, error: String(err && err.message || err) };
  if (err && err.code) o.code = err.code;
  return json_(o);
}

/* ---------------- ENDPOINT ---------------- */
function doGet(e) {
  try {
    requireAuth_(e && e.parameter && e.parameter.token);

    // >>> PJPUR
    if (e && e.parameter && e.parameter.action === 'pjpur') {
      return json_(Object.assign({ ok: true }, readPjpur_(), { ts: new Date().toISOString() }));
    }
    // <<< PJPUR

    const kf = readKelolaanFull_();
    const tot = kf.rows.reduce(function (a, r) { return a + (Number(r.jumlah_kelolaan) || 0); }, 0);
    return json_({
      ok: true,
      sentra: readSheet_('Sentra'),   // sentra tanpa pasangan di sheet Sentra tidak ditampilkan/dihitung (dilaporkan di meta)
      kelolaan: kf.rows,
      banks: readBankHeaders_(),
      personil: readPersonil_().rows,
      pimpinan: readPimpinan_(),   // relasi Personil.id_sentra (kolom A) -> pimpinan (kolom C) ke Sentra.id
      personil_cols: persCols_().map(function (c) { return { k: c.k, l: c.l }; }),
      infrastruktur: readInfra_(),
      profil: readProfil_(),
      meta: { spreadsheet: ss_().getName(), kelolaan_total: tot, kelolaan_baris: kf.rows.length, bank_header: readBankHeaders_().length, sentra_tanpa_pasangan: kf.extra.map(function (s) { return s.nama_sentra; }) },
      ts: new Date().toISOString()
    });
  } catch (err) {
    return errJson_(err);
  }
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'Format permintaan tidak valid' });
  }
  // login & logout tidak butuh token dan tidak perlu lock
  try {
    if (body.action === 'login')  return json_(login_(body));
    if (body.action === 'logout') return json_(logout_(body));
    requireAuth_(body.token);
  } catch (err) {
    return errJson_(err);
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    if (body.action === 'submit') {
      const res = saveSubmission_(body);
      return json_({ ok: true, id: res.id, updated: res.updated });
    }
    if (body.action === 'kelolaan_save')   return json_({ ok: true, result: saveKelolaan_(body) });
    if (body.action === 'kelolaan_delete') return json_({ ok: true, result: deleteKelolaan_(body) });
    if (body.action === 'personil_save')   return json_({ ok: true, result: savePersonil_(body) });
    if (body.action === 'personil_delete') return json_({ ok: true, result: deletePersonil_(body) });
    if (body.action === 'infra_save')       return json_({ ok: true, result: saveInfrastruktur_(body) });
    if (body.action === 'infra_delete')     return json_({ ok: true, result: deleteInfrastruktur_(body) });
    throw new Error('Aksi tidak dikenal');
  } catch (err) {
    return errJson_(err);
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

/* ---------------- LOGIKA SIMPAN ---------------- */
function saveSubmission_(b) {
  const s = b.sentra || {};
  const nama = String(s.nama_sentra || '').trim();
  if (!nama) throw new Error('Nama sentra wajib diisi');
  const divisi = normDivisi_(s.divisi);
  if (divisi !== 'OPR-1' && divisi !== 'OPR-2') throw new Error('Divisi tidak valid');
  const region = Number(s.region);
  if (!(region >= 1 && region <= 10)) throw new Error('Region harus 1 - 10');
  const kota = String(s.kota || '').trim();

  const kel = (b.kelolaan || [])
    .map(function (r) { return { bank: String(r.nama_bank || '').trim(), bisnis: r.bisnis, jml: Math.max(0, Number(r.jumlah_kelolaan) || 0) }; })
    .filter(function (r) { return r.bank; });
  if (!kel.length) throw new Error('Minimal satu bank/kelolaan');
  kel.forEach(function (r) { if (BISNIS.indexOf(r.bisnis) < 0) throw new Error('Bisnis tidak valid: ' + r.bisnis); });

  const n = function (v) { return Math.max(0, Math.floor(Number(v) || 0)); };
  const p = b.personil || {}, inf = b.infrastruktur || {};

  const now = new Date().toISOString();
  const shS = sheet_('Sentra');
  const rows = readSheet_('Sentra');
  const found = rows.filter(function (r) { return String(r.nama_sentra).trim().toLowerCase() === nama.toLowerCase(); })[0];

  // kolom sheet Sentra dicari lewat NAMA header (urutan kolom bebas: id, nama_sentra, kantor, divisi, region, kota, ...)
  const hdr = shS.getRange(1, 1, 1, Math.max(shS.getLastColumn(), 1)).getValues()[0]
    .map(function (h) { return String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''); });
  const ALIAS_S = { id: ['id', 'id_sentra'], nama_sentra: ['nama_sentra', 'nama'], divisi: ['divisi'], region: ['region'], kota: ['kota'], updated_at: ['updated_at'] };
  const colOfS = function (k) { const al = ALIAS_S[k] || [k]; for (var q = 0; q < al.length; q++) { const x = hdr.indexOf(al[q]); if (x >= 0) return x; } return -1; };
  if (colOfS('id') < 0) throw new Error('Sheet Sentra harus punya kolom header "id"');
  const put = function (rowNo, vals) { Object.keys(vals).forEach(function (k) { const c = colOfS(k); if (c >= 0) shS.getRange(rowNo, c + 1).setValue(vals[k]); }); };

  let id, updated = false;
  if (found) {
    id = found.id; updated = true;
    const ids = shS.getRange(1, colOfS('id') + 1, shS.getLastRow(), 1).getValues().map(function (r) { return String(r[0]).trim(); });
    const rowNo = ids.indexOf(String(id).trim()) + 1;
    if (rowNo < 1) throw new Error('Baris sentra ' + nama + ' tidak ditemukan');
    put(rowNo, { nama_sentra: nama, divisi: divisi, region: region, kota: kota, updated_at: now });   // kolom "kantor" tidak diubah
  } else {
    const max = rows.reduce(function (m, r) { return Math.max(m, parseInt(String(r.id).replace(/\D/g, ''), 10) || 0); }, 0);
    id = 'S' + ('0' + (max + 1)).slice(-2);
    if (max + 1 > 99) id = 'S' + (max + 1);
    put(shS.getLastRow() + 1, { id: id, nama_sentra: nama, divisi: divisi, region: region, kota: kota, updated_at: now });   // "kantor" diisi manual di sheet
  }

  writeKelolaanWide_(id, nama, kel);
  writePersonilRow_(id, nama, p);
  writeInfra_({ id: id, nama_sentra: nama }, { mobil_cr_flm: n(inf.mobil_cr_flm), mobil_cit: n(inf.mobil_cit), mesin_hitung: n(inf.mesin_hitung), mesin_sortir: n(inf.mesin_sortir) });
  return { id: id, updated: updated };
}


/* ---------------- KELOLAAN FORMAT HORIZONTAL ----------------
   Sheet "Kelolaan": kolom A = id sentra, kolom B = nama sentra,
   kolom C dst (sampai AL atau lebih) = nama bank di baris 1,
   isi sel = jumlah kelolaan sentra tsb untuk bank tsb.
   Dikonversi ke format "panjang" yang dipakai website. */
function toNum_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  var t = String(v == null ? '' : v).replace(/[^0-9.,\-]/g, '');
  if (!t) return 0;
  if (t.indexOf('.') >= 0 && t.indexOf(',') >= 0) t = t.replace(/\./g, '').replace(',', '.');
  else if ((t.match(/\./g) || []).length > 1) t = t.replace(/\./g, '');
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
  else if (t.indexOf(',') >= 0) t = /^-?\d{1,3}(,\d{3})+$/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.');
  var n = Number(t);
  return isFinite(n) ? n : 0;
}
function normName_(v) { return String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ').replace(/^cou\s+/, ''); }

/* Nama bank di header sheet Kelolaan sering terpotong/berbaris ganda ("MAN DIRI", "DANA MON", "GANE\nSHA").
   cleanBank_ merapikan tampilan; bankKey_ = kunci pembanding (tanpa spasi, huruf kecil) agar "Mandiri" = "MAN DIRI". */
const BANK_NAMES = { mandiri: 'Mandiri', danamon: 'Danamon', maybank: 'Maybank', bukopin: 'Bukopin', muamalat: 'Muamalat',
  sulselbar: 'Sulselbar', kaltim: 'Kaltim', shinhan: 'Shinhan', ganesha: 'Ganesha', cimb: 'CIMB Niaga', cimbniaga: 'CIMB Niaga',
  jatim: 'Jatim', panin: 'Panin', woori: 'Woori', hana: 'Hana', sumut: 'Sumut', arthagraha: 'Artha Graha', megasyariah: 'Mega Syariah', brk: 'BRK', bankmas: 'Bank MAS' };
function bankKey_(v) { const k = String(v == null ? '' : v).toLowerCase().replace(/\s+/g, ''); return k === 'cimbniaga' ? 'cimb' : k; }
function cleanBank_(v) {
  const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const k = t.toLowerCase().replace(/\s+/g, '');
  return BANK_NAMES[k] || t;
}

/* Kelolaan -> Sentra: cocokkan lewat NAMA lebih dulu. ID hanya dipakai bila nama di sheet Sentra mirip
   (penomoran ID antar sheet bisa berbeda, mis. S01 = Ambon di Kelolaan tapi Banda Aceh di sheet lain). */
function matchSentra_(a, b, byId, byName) {
  const nb = normName_(b);
  if (nb && byName[nb]) return byName[nb];
  if (!nb && byName[normName_(a)]) return byName[normName_(a)];
  const s = byId[String(a || '').trim().toUpperCase()];
  if (!s) return null;
  if (!nb) return s;
  const ns = normName_(s.nama_sentra);
  return (ns.indexOf(nb) >= 0 || nb.indexOf(ns) >= 0) ? s : null;
}
const SKIP_ROW_ = /^(total|jumlah|grand total|sub ?total|rata)/i;

// daftar bank = header kolom C dst. di sheet Kelolaan (format horizontal),
// atau nilai unik kolom nama_bank (format lama). Dipakai untuk total user/bank.
function readBankHeaders_() {
  const sh = sheet_('Kelolaan');
  const v = sh.getDataRange().getValues();
  if (!v.length) return [];
  const h = v[0].map(function (x) { return String(x).trim(); });
  const seen = {}, out = [];
  const add = function (name) {
    const k = bankKey_(name);
    if (k && !seen[k]) { seen[k] = 1; out.push(cleanBank_(name)); }
  };
  const iBank = h.map(function (x) { return x.toLowerCase(); }).indexOf('nama_bank');
  if (iBank >= 0) v.slice(1).forEach(function (r) { add(r[iBank]); });
  else for (var c = 2; c < h.length; c++) add(h[c]);
  return out;
}

function readKelolaan_() { return readKelolaanFull_().rows; }

/* Format horizontal: A = id, B = nama sentra, C..AD = bank. Angka 0 / kosong DIABAIKAN.
   Mengembalikan { rows: baris panjang, extra: sentra yang ada di Kelolaan tapi tidak ada di sheet Sentra }.
   "extra" ikut dikirim sebagai sentra supaya total kelolaan = jumlah seluruh angka di sheet Kelolaan. */
function readKelolaanFull_() {
  const sh = sheet_('Kelolaan');
  const v = sh.getDataRange().getValues();
  if (v.length < 2) return { rows: [], extra: [] };
  const h = v[0].map(function (x) { return String(x).trim(); });
  // format lama (panjang): ada kolom nama_bank
  if (h.map(function (x) { return x.toLowerCase(); }).indexOf('nama_bank') >= 0) return { rows: readSheet_('Kelolaan'), extra: [] };

  const sentra = readSheet_('Sentra'), byId = {}, byName = {};
  sentra.forEach(function (s) { byId[String(s.id).trim().toUpperCase()] = s; byName[normName_(s.nama_sentra)] = s; });
  const out = [], extra = [], usedId = {};
  sentra.forEach(function (s) { usedId[String(s.id).trim().toUpperCase()] = 1; });
  const seenExtra = {};
  v.slice(1).forEach(function (r, i) {
    const a = String(r[0] == null ? '' : r[0]).trim(), b = String(r[1] == null ? '' : r[1]).trim();
    if (!a && !b) return;
    if (SKIP_ROW_.test(b) || SKIP_ROW_.test(a)) return;          // baris total/jumlah jangan ikut dihitung
    var s = matchSentra_(a, b, byId, byName);
    if (!s) {                                                      // tidak ada di sheet Sentra -> buat sentra sementara
      const nk = normName_(b || a);
      s = seenExtra[nk];
      if (!s) {
        const id = (a && !usedId[a.toUpperCase()]) ? a : 'K' + ('00' + (i + 2)).slice(-3);
        usedId[id.toUpperCase()] = 1;
        s = { id: id, nama_sentra: b || a, divisi: '', region: '', kota: '', kantor: '' };
        seenExtra[nk] = s; extra.push(s);
      }
    }
    for (var c = 2; c < h.length; c++) {
      if (!h[c]) continue;
      const val = toNum_(r[c]);
      if (val > 0) out.push({ id_sentra: s.id, nama_sentra: s.nama_sentra, nama_bank: cleanBank_(h[c]), bisnis: '-', jumlah_kelolaan: val });
    }
  });
  return { rows: out, extra: extra };
}

function writeKelolaanWide_(id, nama, kel) {
  const sh = sheet_('Kelolaan');
  if (sh.getLastRow() === 0 || sh.getLastColumn() < 2) sh.getRange(1, 1, 1, 2).setValues([['id_sentra', 'nama_sentra']]);
  var lastCol = Math.max(2, sh.getLastColumn());
  var head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (x) { return String(x).trim(); });
  const colOf = {};
  head.forEach(function (x, i) { if (i >= 2 && x) colOf[bankKey_(x)] = i; });
  const sums = {};
  kel.forEach(function (r) {
    const k = bankKey_(r.bank);
    if (!(k in colOf)) { head.push(r.bank); colOf[k] = head.length - 1; sh.getRange(1, head.length).setValue(r.bank); }
    sums[k] = (sums[k] || 0) + r.jml;
  });
  const width = head.length, last = sh.getLastRow();
  var rowIdx = -1;
  if (last > 1) {
    const ab = sh.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < ab.length; i++) {
      if (normName_(ab[i][1]) === normName_(nama) || String(ab[i][0]).trim().toUpperCase() === String(id).toUpperCase()) { rowIdx = i + 2; break; }
    }
  }
  if (rowIdx < 0) rowIdx = Math.max(last, 1) + 1;
  const row = [];
  for (var c = 0; c < width; c++) row.push('');
  row[0] = id; row[1] = nama;
  Object.keys(sums).forEach(function (k) { row[colOf[k]] = sums[k]; });
  sh.getRange(rowIdx, 1, 1, width).setValues([row]);
}

/* ---------------- CRUD KELOLAAN (menu Edit > Edit Kelolaan) ----------------
   kelolaan_save   : { id_sentra, items:[{nama_bank, jumlah_kelolaan}] }
                     -> menimpa seluruh baris kelolaan sentra tsb (baris baru jika belum ada,
                        bank yang tidak ada di items dikosongkan).
   kelolaan_delete : { id_sentra } -> menghapus baris kelolaan sentra tsb. */
function findSentra_(idSentra) {
  const id = String(idSentra || '').trim().toUpperCase();
  if (!id) throw new Error('id_sentra wajib diisi');
  const s = readSheet_('Sentra').filter(function (r) { return String(r.id).trim().toUpperCase() === id; })[0];
  if (!s) throw new Error('Sentra ' + idSentra + ' tidak ditemukan di sheet Sentra');
  return s;
}

function findKelolaanRow_(sh, id, nama) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const ab = sh.getRange(2, 1, last - 1, 2).getValues();
  for (var i = 0; i < ab.length; i++) {
    if (String(ab[i][0]).trim().toUpperCase() === String(id).toUpperCase() || normName_(ab[i][1]) === normName_(nama)) return i + 2;
  }
  return -1;
}

function saveKelolaan_(b) {
  const s = findSentra_(b.id_sentra);
  const merged = {}, order = [];
  (b.items || []).forEach(function (r) {
    const bank = String((r && r.nama_bank) || '').trim().replace(/\s+/g, ' ');
    const jml = Math.max(0, toNum_(r && r.jumlah_kelolaan));
    if (!bank) return;
    if (jml <= 0) throw new Error('Jumlah kelolaan untuk ' + bank + ' harus lebih dari 0');
    const k = bankKey_(bank);
    if (!(k in merged)) { merged[k] = { bank: bank, bisnis: '-', jml: 0 }; order.push(k); }
    merged[k].jml += jml;
  });
  if (!order.length) throw new Error('Minimal satu bank dengan jumlah kelolaan > 0 (gunakan Hapus untuk mengosongkan)');
  const kel = order.map(function (k) { return merged[k]; });
  writeKelolaanWide_(s.id, s.nama_sentra, kel);
  return { id_sentra: s.id, banks: kel.length, total: kel.reduce(function (a, r) { return a + r.jml; }, 0) };
}

function deleteKelolaan_(b) {
  const s = findSentra_(b.id_sentra);
  const sh = sheet_('Kelolaan');
  const row = findKelolaanRow_(sh, s.id, s.nama_sentra);
  if (row < 0) throw new Error('Data kelolaan ' + s.nama_sentra + ' tidak ditemukan');
  sh.deleteRow(row);
  return { id_sentra: s.id, deleted: true };
}

/* ---------------- PERSONIL (sheet "Personil") ----------------
   Struktur sheet: A = id_sentra, B = nama_sentra, C = Pimpinan (teks, tidak dihitung),
   D sampai O = jumlah pegawai per posisi (Manager, Assistant, Leader, Scheduler, Admin, Restocker, FLM, ...).
   Total pegawai = jumlah kolom D..O. Nama posisi diambil dari header baris 1, jadi menambah/mengganti nama posisi
   cukup dilakukan di sheet. */
const PERS_FIRST = 3, PERS_LAST = 14;   // indeks kolom (0 = A): D = 3 ... O = 14

function colLetter_(i) { var s = ''; i++; while (i > 0) { var m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }

function persCols_() {
  const sh = sheet_('Personil');
  const h = sh.getRange(1, 1, 1, PERS_LAST + 1).getValues()[0];
  const cols = [], used = {};
  for (var c = PERS_FIRST; c <= PERS_LAST; c++) {
    const label = String(h[c] == null ? '' : h[c]).replace(/\s+/g, ' ').trim() || ('Kolom ' + colLetter_(c));
    var k = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || ('kolom_' + colLetter_(c).toLowerCase());
    if (used[k]) k = k + '_' + colLetter_(c).toLowerCase();
    used[k] = 1;
    cols.push({ c: c, k: k, l: label });
  }
  return cols;
}

// satu objek per sentra: { id_sentra, nama_sentra, pimpinan, total_pegawai (= D..O), posisi:[{k,l,v}] }
function readPersonil_() {
  const cols = persCols_(), sh = sheet_('Personil'), last = sh.getLastRow();
  if (last < 2) return { rows: [], cols: cols };
  const v = sh.getRange(2, 1, last - 1, PERS_LAST + 1).getValues();
  const sentra = readSheet_('Sentra'), byId = {}, byName = {};
  sentra.forEach(function (s) { byId[String(s.id).trim().toUpperCase()] = s; byName[normName_(s.nama_sentra)] = s; });
  const byKey = {}, out = [];
  v.forEach(function (r) {
    const a = String(r[0] == null ? '' : r[0]).trim(), b = String(r[1] == null ? '' : r[1]).trim();
    if (!a && !b) return;
    if (SKIP_ROW_.test(b) || SKIP_ROW_.test(a)) return;
    const s = matchSentra_(a, b, byId, byName);
    const id = s ? s.id : a, nama = s ? s.nama_sentra : b, key = String(id).toUpperCase();
    const posisi = cols.map(function (c) { return { k: c.k, l: c.l, v: Math.max(0, toNum_(r[c.c])) }; });
    if (byKey[key]) {   // dua baris untuk sentra yang sama -> dijumlahkan
      byKey[key].posisi.forEach(function (x, i) { x.v += posisi[i].v; });
    } else {
      byKey[key] = { id_sentra: id, nama_sentra: nama, pimpinan: String(r[2] == null ? '' : r[2]).trim(), posisi: posisi };
      out.push(byKey[key]);
    }
  });
  out.forEach(function (o) { o.total_pegawai = o.posisi.reduce(function (a, x) { return a + x.v; }, 0); });
  return { rows: out, cols: cols };
}

/* Tabel relasi PIMPINAN: Personil.id_sentra (kolom A, kunci relasi) -> nama pimpinan (kolom C).
   Dibaca apa adanya dari sheet Personil; frontend menyambungkannya ke sheet Sentra lewat id_sentra = Sentra.id. */
function readPimpinan_() {
  const sh = sheet_('Personil'), last = sh.getLastRow();
  if (last < 2) return [];
  const v = sh.getRange(2, 1, last - 1, 3).getValues();
  const out = [];
  v.forEach(function (r) {
    const id = String(r[0] == null ? '' : r[0]).trim();
    const pim = String(r[2] == null ? '' : r[2]).trim();
    if (!id || SKIP_ROW_.test(id) || !pim) return;
    out.push({ id_sentra: id, pimpinan: pim });
  });
  return out;
}

function findPersonilRow_(sh, id, nama) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const ab = sh.getRange(2, 1, last - 1, 2).getValues();
  for (var i = 0; i < ab.length; i++) {
    if (normName_(ab[i][1]) === normName_(nama) || String(ab[i][0]).trim().toUpperCase() === String(id).toUpperCase()) return i + 2;
  }
  return -1;
}

// tulis kolom D..O untuk satu sentra (baris baru bila belum ada); kolom C (Pimpinan) tidak disentuh
function writePersonilRow_(id, nama, obj) {
  const cols = persCols_(), sh = sheet_('Personil');
  var row = findPersonilRow_(sh, id, nama);
  if (row < 0) { row = Math.max(sh.getLastRow(), 1) + 1; sh.getRange(row, 1, 1, 2).setValues([[id, nama]]); }
  const vals = cols.map(function (c) {
    const x = Number((obj || {})[c.k]);
    if ((obj || {})[c.k] !== undefined && (obj || {})[c.k] !== '' && (!isFinite(x) || x < 0)) throw new Error('Nilai ' + c.l + ' tidak valid');
    return Math.max(0, Math.floor(x || 0));
  });
  sh.getRange(row, PERS_FIRST + 1, 1, vals.length).setValues([vals]);
  return vals.reduce(function (a, x) { return a + x; }, 0);
}

function savePersonil_(b) {
  const s = findSentra_(b.id_sentra);
  const total = writePersonilRow_(s.id, s.nama_sentra, b.personil || {});
  return { id_sentra: s.id, total_pegawai: total };
}

function deletePersonil_(b) {
  const s = findSentra_(b.id_sentra);
  const sh = sheet_('Personil'), row = findPersonilRow_(sh, s.id, s.nama_sentra);
  if (row < 0) throw new Error('Data personil ' + s.nama_sentra + ' tidak ditemukan');
  sh.getRange(row, PERS_FIRST + 1, 1, PERS_LAST - PERS_FIRST + 1).clearContent();   // kosongkan D..O, Pimpinan tetap
  return { id_sentra: s.id, deleted: true };
}

/** Diagnosa personil: jalankan dari editor lalu lihat View > Logs. */
function cekPersonil() {
  const r = readPersonil_();
  Logger.log('Kolom posisi (D..O): ' + r.cols.map(function (c) { return colLetter_(c.c) + '=' + c.l; }).join(', '));
  var tot = 0;
  r.rows.forEach(function (o) { tot += o.total_pegawai; Logger.log(o.nama_sentra + ' : ' + o.total_pegawai + ' pegawai'); });
  Logger.log('TOTAL pegawai semua baris: ' + tot);
}

/* ---------------- INFRASTRUKTUR (sheet "Infrastruktur") ----------------
   Header (urutan kolom bebas, dicari lewat NAMA header, huruf besar/kecil & "-" / "_" diabaikan):
     id_sentra | nama_sentra | mobil_cr_flm | mobil-cit | mesin_hitung | mesin_sortir
   - Baris dicocokkan ke sheet Sentra lewat NAMA lebih dulu (penomoran ID antar sheet bisa berbeda),
     sama seperti sheet Kelolaan & Personil.
   - Kolom yang belum ada di header akan ditambahkan otomatis di kolom paling kanan. */
const INFRA_KEYS = ['mobil_cr_flm', 'mobil_cit', 'mesin_hitung', 'mesin_sortir'];
const INFRA_ALIAS = {
  mobil_cr_flm: ['mobil_cr_flm', 'mobil_crflm', 'mobil_cr', 'mobil_flm'],
  mobil_cit:    ['mobil_cit', 'mobilcit', 'mobil_cit_'],
  mesin_hitung: ['mesin_hitung', 'mesinhitung'],
  mesin_sortir: ['mesin_sortir', 'mesinsortir']
};
function normHdr_(h) { return String(h == null ? '' : h).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''); }

// membaca sheet Infrastruktur -> { sh, cid, cnm, ck:{key:kolom}, map:{ID_SENTRA:{row, vals, exact}} }
function infraIndex_() {
  const sh = sheet_('Infrastruktur');
  const last = sh.getLastRow(), lastC = Math.max(sh.getLastColumn(), 1);
  const hdr = sh.getRange(1, 1, 1, lastC).getValues()[0].map(normHdr_);
  const col = function (names) { for (var q = 0; q < names.length; q++) { const x = hdr.indexOf(names[q]); if (x >= 0) return x; } return -1; };
  var cid = col(['id_sentra', 'id']), cnm = col(['nama_sentra', 'nama']);
  if (cid < 0) cid = 0;
  if (cnm < 0) cnm = 1;
  const ck = {};
  INFRA_KEYS.forEach(function (k) { ck[k] = col(INFRA_ALIAS[k]); });
  const map = {};
  if (last >= 2) {
    const v = sh.getRange(2, 1, last - 1, lastC).getValues();
    const sentra = readSheet_('Sentra'), byId = {}, byName = {};
    sentra.forEach(function (s) { byId[String(s.id).trim().toUpperCase()] = s; byName[normName_(s.nama_sentra)] = s; });
    v.forEach(function (r, i) {
      const a = String(r[cid] == null ? '' : r[cid]).trim(), b = String(r[cnm] == null ? '' : r[cnm]).trim();
      if (!a && !b) return;
      if (SKIP_ROW_.test(b) || SKIP_ROW_.test(a)) return;
      const s = matchSentra_(a, b, byId, byName);
      if (!s) return;
      const exact = !!normName_(b) && normName_(b) === normName_(s.nama_sentra);
      const key = String(s.id).trim().toUpperCase();
      if (map[key] && (map[key].exact || !exact)) return;   // kecocokan nama persis diutamakan; selain itu baris pertama
      const vals = {};
      INFRA_KEYS.forEach(function (k) { vals[k] = ck[k] >= 0 ? Math.max(0, toNum_(r[ck[k]])) : 0; });
      map[key] = { row: i + 2, exact: exact, vals: vals, sentra: s };
    });
  }
  return { sh: sh, cid: cid, cnm: cnm, ck: ck, map: map };
}

// satu objek per sentra: { id_sentra, nama_sentra, mobil_cr_flm, mobil_cit, mesin_hitung, mesin_sortir }
function readInfra_() {
  const ix = infraIndex_(), out = [];
  Object.keys(ix.map).forEach(function (k) {
    const m = ix.map[k];
    const o = { id_sentra: m.sentra.id, nama_sentra: m.sentra.nama_sentra };
    INFRA_KEYS.forEach(function (x) { o[x] = m.vals[x]; });
    out.push(o);
  });
  return out;
}

// tulis ke kolom sesuai NAMA header; baris baru bila sentra belum ada
function writeInfra_(s, vals) {
  const ix = infraIndex_(), sh = ix.sh;
  var lastC = Math.max(sh.getLastColumn(), 2);
  INFRA_KEYS.forEach(function (k) {
    if (ix.ck[k] < 0) { lastC++; sh.getRange(1, lastC).setValue(k); ix.ck[k] = lastC - 1; }
  });
  const hit = ix.map[String(s.id).trim().toUpperCase()];
  const row = hit ? hit.row : Math.max(sh.getLastRow(), 1) + 1;
  if (!hit) { sh.getRange(row, ix.cid + 1).setValue(s.id); sh.getRange(row, ix.cnm + 1).setValue(s.nama_sentra); }
  INFRA_KEYS.forEach(function (k) {
    const n = Number((vals || {})[k]);
    if ((vals || {})[k] !== undefined && (vals || {})[k] !== '' && (!isFinite(n) || n < 0)) throw new Error('Nilai ' + k + ' tidak valid');
    sh.getRange(row, ix.ck[k] + 1).setValue(Math.max(0, Math.floor(n || 0)));
  });
}

/* infra_save   : { id_sentra, infra:{mobil_cr_flm, mobil_cit, mesin_hitung, mesin_sortir} } -> menimpa nilai sentra tsb.
   infra_delete : { id_sentra } -> mengosongkan nilai infrastruktur sentra tsb (baris & ID tetap ada). */
function saveInfrastruktur_(b) {
  const s = findSentra_(b.id_sentra);
  const v = b.infra || {};
  const vals = {};
  INFRA_KEYS.forEach(function (k) {
    const n = Number(v[k]);
    if (v[k] !== undefined && v[k] !== '' && (!isFinite(n) || n < 0)) throw new Error('Nilai ' + k + ' tidak valid');
    vals[k] = Math.max(0, Math.floor(n || 0));
  });
  if (!INFRA_KEYS.some(function (k) { return vals[k] > 0; })) throw new Error('Isi minimal satu unit dengan jumlah > 0 (gunakan Hapus untuk mengosongkan)');
  writeInfra_(s, vals);
  return Object.assign({ id_sentra: s.id }, vals);
}

function deleteInfrastruktur_(b) {
  const s = findSentra_(b.id_sentra);
  const ix = infraIndex_(), hit = ix.map[String(s.id).trim().toUpperCase()];
  if (!hit) throw new Error('Data infrastruktur ' + s.nama_sentra + ' tidak ditemukan');
  INFRA_KEYS.forEach(function (k) { if (ix.ck[k] >= 0) ix.sh.getRange(hit.row, ix.ck[k] + 1).clearContent(); });
  return { id_sentra: s.id, deleted: true };
}

/** Diagnosa infrastruktur: jalankan dari editor lalu lihat View > Logs. */
function cekInfra() {
  const ix = infraIndex_();
  Logger.log('Kolom: ' + JSON.stringify(ix.ck) + ' | id=' + ix.cid + ' nama=' + ix.cnm);
  readInfra_().forEach(function (o) { Logger.log(o.nama_sentra + ' : CR FLM ' + o.mobil_cr_flm + ', CIT ' + o.mobil_cit + ', hitung ' + o.mesin_hitung + ', sortir ' + o.mesin_sortir); });
}

/* ---------------- PROFIL COU (menu Profil COU > Tampilkan Profil) ----------------
   Hanya BACA sheet "ProfilCOU" (nama sheet tidak peka huruf besar/kecil).
   Kolom yang dikenali (header bebas huruf besar/kecil): id_sentra, alamat, gambar url.
   URL gambar diambil dari: teks sel, hyperlink sel, atau rumus =IMAGE("url") / =HYPERLINK("url"). */
function readProfil_() {
  const sh = sheet_('ProfilCOU');
  const lastR = sh.getLastRow(), lastC = sh.getLastColumn();
  if (lastR < 2 || lastC < 1) return [];
  const rng = sh.getRange(1, 1, lastR, lastC);
  const disp = rng.getDisplayValues(), fx = rng.getFormulas(), rich = rng.getRichTextValues();
  const head = disp[0].map(function (h) { return String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''); });
  const out = [];
  for (var i = 1; i < lastR; i++) {
    if (!disp[i].some(function (x) { return String(x).trim() !== ''; })) continue;
    const o = {};
    head.forEach(function (k, c) {
      if (!k) return;
      var v = disp[i][c];
      var u = '';
      var m = /(?:IMAGE|HYPERLINK)\(\s*"([^"]+)"/i.exec(fx[i][c] || '');
      if (m) u = m[1];
      if (!u && rich[i][c]) {
        u = rich[i][c].getLinkUrl() || '';
        if (!u) { var runs = rich[i][c].getRuns(); for (var r = 0; r < runs.length && !u; r++) u = runs[r].getLinkUrl() || ''; }
      }
      o[k] = (u && !/^https?:\/\//i.test(String(v).trim())) ? u : v;   // jika sel berisi teks lain, pakai URL-nya
    });
    out.push(o);
  }
  return out;
}

/* ---------------- PJPUR (menu PJPUR) ----------------
   Membaca sheet "pjpur" apa adanya (semua kolom ber-header).
   URL asli untuk kolom link diambil dari hyperlink sel / rumus =HYPERLINK(). */
const PJPUR_SHEET = 'pjpur';

function readPjpur_() {
  const want = PJPUR_SHEET.toLowerCase();
  const sh = ss_().getSheets().filter(function (s) { return s.getName().trim().toLowerCase() === want; })[0];
  if (!sh) throw new Error('Sheet "' + PJPUR_SHEET + '" tidak ditemukan');
  const lastR = sh.getLastRow(), lastC = sh.getLastColumn();
  if (lastR < 1 || lastC < 1) return { headers: [], rows: [], links: [] };

  const rng  = sh.getRange(1, 1, lastR, lastC);
  const disp = rng.getDisplayValues();
  const rich = rng.getRichTextValues();
  const fx   = rng.getFormulas();

  const keep = [];
  disp[0].forEach(function (h, c) { if (String(h).trim()) keep.push(c); });
  const headers = keep.map(function (c) { return String(disp[0][c]).trim(); });

  const rows = [], links = [];
  for (var i = 1; i < lastR; i++) {
    if (!disp[i].some(function (x) { return String(x).trim() !== ''; })) continue;
    rows.push(keep.map(function (c) { return disp[i][c]; }));
    links.push(keep.map(function (c) {
      var rt = rich[i][c], u = rt ? rt.getLinkUrl() : '';
      if (!u && rt) {
        var runs = rt.getRuns();
        for (var k = 0; k < runs.length && !u; k++) u = runs[k].getLinkUrl();
      }
      if (!u) { var m = /HYPERLINK\(\s*"([^"]+)"/i.exec(fx[i][c] || ''); if (m) u = m[1]; }
      return u || '';
    }));
  }
  return { headers: headers, rows: rows, links: links };
}

/* ---------------- HELPER ---------------- */
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
// Spreadsheet DATA (sheet Sentra, Kelolaan, Personil, Infrastruktur, ProfilCOU, pjpur) = OPERASIONAL-HUB 2026.
// Dibuka lewat ID agar selalu membaca spreadsheet yang benar, di mana pun script ini ditempel.
const DATA_SS_ID = '1NnCNC1nbjJ0b6-JsnCs2cWAUHW3v43oNViTJRg9PfCg';
let SS_CACHE_ = null;
function ss_() { return SS_CACHE_ || (SS_CACHE_ = SpreadsheetApp.openById(DATA_SS_ID)); }

function sheet_(name) {
  let sh = ss_().getSheetByName(name);
  if (!sh) {   // toleran huruf besar/kecil & spasi, mis. "profilCOU" = "ProfilCOU"
    const want = String(name).trim().toLowerCase();
    sh = ss_().getSheets().filter(function (x) { return x.getName().trim().toLowerCase() === want; })[0];
  }
  if (!sh) sh = ss_().insertSheet(name);
  const head = SHEETS[name];
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#0c1322').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  }
  return sh;
}

function readSheet_(name) {
  const sh = sheet_(name);
  const v = sh.getDataRange().getValues();
  if (v.length < 2) return [];
  const h = v[0].map(function (k) { return String(k).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''); });
  return v.slice(1)
    .filter(function (r) { return r.some(function (c) { return c !== ''; }); })
    .map(function (r) {
      const o = {}; h.forEach(function (k, i) { if (k) o[k] = r[i]; });
      if (o.id === undefined && o.id_sentra !== undefined) o.id = o.id_sentra;
      if (o.id_sentra === undefined && o.id !== undefined) o.id_sentra = o.id;
      return o;
    });
}

// hapus baris milik id lalu tulis ulang (kolom pertama = id sentra)
function replaceRows_(name, id, newRows) {
  const sh = sheet_(name), width = SHEETS[name].length, last = sh.getLastRow();
  let keep = [];
  if (last > 1) {
    keep = sh.getRange(2, 1, last - 1, width).getValues().filter(function (r) { return String(r[0]) !== String(id); });
    sh.getRange(2, 1, last - 1, width).clearContent();
  }
  const all = keep.concat(newRows);
  if (all.length) sh.getRange(2, 1, all.length, width).setValues(all);
}


/* ---------------- DIAGNOSA ----------------
   Jalankan `cekKelolaan` dari editor (Run) lalu buka View > Logs.
   Menampilkan: jumlah bank (header), total kelolaan, total per sentra, dan baris Kelolaan yang tidak ketemu di sheet Sentra. */
function cekKelolaan() {
  const kf = readKelolaanFull_(), rows = kf.rows;
  Logger.log('Spreadsheet dibaca: ' + ss_().getName());
  const banks = readBankHeaders_();
  const per = {}; let total = 0;
  rows.forEach(function (r) {
    const k = r.nama_sentra; per[k] = per[k] || { jml: 0, bank: 0 };
    per[k].jml += Number(r.jumlah_kelolaan) || 0; per[k].bank++; total += Number(r.jumlah_kelolaan) || 0;
  });
  Logger.log('TOTAL user/bank (header): ' + banks.length);
  Logger.log('TOTAL kelolaan terbaca : ' + total + '  (dari ' + Object.keys(per).length + ' sentra)');
  Object.keys(per).forEach(function (k) { Logger.log(k + ' : ' + per[k].jml + ' kelolaan, ' + per[k].bank + ' bank'); });

  const sh = sheet_('Kelolaan'), v = sh.getDataRange().getValues();
  const sentra = readSheet_('Sentra'), byId = {}, byName = {};
  sentra.forEach(function (s) { byId[String(s.id).trim().toUpperCase()] = s; byName[normName_(s.nama_sentra)] = s; });
  const miss = [];
  v.slice(1).forEach(function (r) {
    const a = String(r[0] == null ? '' : r[0]).trim(), b = String(r[1] == null ? '' : r[1]).trim();
    if ((a || b) && !matchSentra_(a, b, byId, byName)) miss.push(a + ' ' + b);
  });
  Logger.log('Baris Kelolaan TANPA pasangan di sheet Sentra (' + miss.length + '): ' + miss.join(' | '));
}

/* ---------------- DATA DUMMY ---------------- */
// kelolaan = JUMLAH (angka biasa, bukan Rp); personil = [driver, cust.restock, cust.FLM, cust.driver, admin, manager, asmen]; infra = [mesin hitung, mesin sortir, mobil CR FLM]
const SEED = /*SEED_START*/[
{"nama":"COU Jakarta Pusat","divisi":"Opr 1","region":1,"kota":"Jakarta","banks":[["BCA","CR & FLM",120],["Mandiri","CIT",95],["BNI","SLM",60],["BRI","CR & FLM",80],["CIMB Niaga","CIT",40]],"personil":[28,14,8,6,5,3,2],"infra":[22,12,26]},
{"nama":"COU Jakarta Selatan","divisi":"Opr 1","region":1,"kota":"Jakarta","banks":[["BCA","CIT",70],["Permata","CR & FLM",35],["Danamon","SLM",28],["OCBC","CR & FLM",30]],"personil":[18,9,5,4,3,2,1],"infra":[14,8,17]},
{"nama":"COU Bandung","divisi":"Opr 1","region":2,"kota":"Bandung","banks":[["Mandiri","CR & FLM",55],["BRI","CIT",48],["BNI","CR & FLM",40],["BTN","SLM",22]],"personil":[16,8,4,4,3,2,1],"infra":[10,6,13]},
{"nama":"COU Semarang","divisi":"Opr 2","region":3,"kota":"Semarang","banks":[["BCA","CR & FLM",50],["BRI","CR & FLM",62],["Mandiri","SLM",33],["Panin","CIT",18]],"personil":[14,7,4,3,3,2,1],"infra":[9,5,11]},
{"nama":"COU Surabaya","divisi":"Opr 2","region":4,"kota":"Surabaya","banks":[["BCA","CR & FLM",90],["Mandiri","CIT",75],["BNI","CR & FLM",58],["BRI","SLM",44],["Maybank","CIT",26]],"personil":[24,12,7,5,4,3,2],"infra":[19,11,22]},
{"nama":"COU Medan","divisi":"Opr 2","region":5,"kota":"Medan","banks":[["BRI","CR & FLM",68],["Mandiri","CR & FLM",52],["BCA","CIT",46],["BNI","SLM",31]],"personil":[17,9,5,4,3,2,1],"infra":[11,7,14]},
{"nama":"COU Makassar","divisi":"Opr 2","region":6,"kota":"Makassar","banks":[["BRI","CR & FLM",57],["Mandiri","CIT",41],["BNI","CR & FLM",36],["BSI","SLM",24]],"personil":[13,7,4,3,2,2,1],"infra":[9,5,10]},
{"nama":"COU Denpasar","divisi":"Opr 1","region":7,"kota":"Denpasar","banks":[["BCA","CR & FLM",44],["Mandiri","CR & FLM",38],["BNI","CIT",27],["Danamon","SLM",16]],"personil":[9,5,3,2,2,1,1],"infra":[6,4,8]},
{"nama":"COU Palembang","divisi":"Opr 2","region":8,"kota":"Palembang","banks":[["BRI","CR & FLM",49],["Mandiri","SLM",34],["BCA","CIT",29],["BNI","CR & FLM",25]],"personil":[11,6,3,3,2,1,1],"infra":[7,4,9]},
{"nama":"COU Balikpapan","divisi":"Opr 1","region":9,"kota":"Balikpapan","banks":[["Mandiri","CR & FLM",43],["BRI","CIT",35],["BCA","CR & FLM",32],["BNI","SLM",19]],"personil":[10,5,3,2,2,1,1],"infra":[7,4,9]},
{"nama":"COU Pontianak","divisi":"Opr 2","region":10,"kota":"Pontianak","banks":[["BRI","CR & FLM",37],["Mandiri","CIT",28],["BNI","SLM",17]],"personil":[8,4,2,2,2,1,1],"infra":[5,3,7]},
{"nama":"COU Manado","divisi":"Opr 1","region":10,"kota":"Manado","banks":[["BRI","CR & FLM",33],["Mandiri","CR & FLM",29],["BCA","CIT",21]],"personil":[7,4,2,2,1,1,1],"infra":[5,3,6]}
]/*SEED_END*/;

/** Jalankan SEKALI dari editor untuk mengisi spreadsheet dengan data dummy (data lama dikosongkan). */
function seedDummy() {
  const ui = SpreadsheetApp.getUi();
  if (ui.alert('PERINGATAN', 'Ini akan MENGHAPUS data pada sheet Sentra, Kelolaan, Personil, Infrastruktur dan menggantinya dengan data dummy. Lanjutkan?', ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  Object.keys(SHEETS).forEach(function (name) {
    const sh = sheet_(name), last = sh.getLastRow();
    if (last > 1) sh.getRange(2, 1, last - 1, SHEETS[name].length).clearContent();
  });
  const now = new Date().toISOString();
  const S = [], K = [], P = [], I = [];
  SEED.forEach(function (s, i) {
    const id = 'S' + ('0' + (i + 1)).slice(-2);
    S.push([id, s.nama, s.divisi, s.region, s.kota, now]);
    s.banks.forEach(function (b) { K.push([id, s.nama, b[0], b[1], b[2]]); });
    const tot = s.personil.reduce(function (a, c) { return a + c; }, 0);
    P.push([id, s.nama].concat(s.personil).concat([tot]));
    I.push([id, s.nama, s.infra[2], 0, s.infra[0], s.infra[1]]);
  });
  [['Sentra', S], ['Kelolaan', K], ['Personil', P], ['Infrastruktur', I]].forEach(function (x) {
    sheet_(x[0]).getRange(2, 1, x[1].length, SHEETS[x[0]].length).setValues(x[1]);
  });
  sheet_('Kelolaan').getRange('E2:E').setNumberFormat('#,##0');
  ss_().toast('Data dummy berhasil dibuat: ' + S.length + ' sentra', 'Sentra Hub', 5);
}
