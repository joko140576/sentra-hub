/**
 * ============================================================
 *  SENTRA HUB – GAS KALKULASI (project Apps Script TERPISAH)
 * ============================================================
 *  Menu "Kalkulasi": Revenue COU - OPEX (SDM + Infrastruktur).
 *  File ini TIDAK menyentuh Code_GAS_new.gs. Keduanya hidup di project
 *  Apps Script yang berbeda dan hanya sama-sama MEMBACA spreadsheet data.
 *
 *  CARA PASANG
 *  1. https://script.google.com > New project (BUKAN project GAS lama).
 *     Beri nama mis. "Sentra Hub - Kalkulasi". Tempel seluruh kode ini.
 *  2. Isi 2 konstanta di bawah:
 *       DATA_SS_ID  = ID spreadsheet data (sama dengan GAS lama)
 *       OLD_GAS_URL = URL /exec GAS LAMA (dipakai hanya untuk memeriksa token login)
 *  3. Pilih fungsi `setupKalkulasi` > Run > izinkan akses
 *     (izin spreadsheet + izin "connect to external service").
 *     Fungsi ini membuat sheet "HargaJasa" & "ParamKalkulasi" di spreadsheet data
 *     dan mengisi daftar bank dari sheet Kelolaan.
 *  4. Deploy > New deployment > Web app
 *       Execute as : Me      |  Who has access : Anyone
 *     Salin URL /exec, tempel ke KALK_URL di kalkulasi.html.
 *  5. Setiap mengubah kode: Deploy > Manage deployments > Edit > New version.
 *
 *  LOGIN
 *  Token login dibuat oleh GAS lama (CacheService per-project, tidak bisa dibaca
 *  project ini). Maka setiap token diverifikasi ke GAS lama lewat UrlFetchApp,
 *  hasilnya di-cache 2 menit. Tidak ada password yang disimpan di sini.
 *
 *  SHEET BARU (otomatis dibuat, boleh diisi/diubah manual)
 *  HargaJasa       : nama_bank | harga_crflm | updated_at
 *                    -> harga jasa CR & FLM per 1 kelolaan, per bank.
 *  ParamKalkulasi  : id_sentra | nama_sentra | gaji_rata2 | sewa_mobil |
 *                    biaya_mesin_hitung | biaya_mesin_sortir | updated_at
 *                    -> kunci = id_sentra. Baris id_sentra = DEFAULT dipakai
 *                       untuk COU yang belum punya baris sendiri.
 */

const DATA_SS_ID  = '1NnCNC1nbjJ0b6-JsnCs2cWAUHW3v43oNViTJRg9PfCg';   // sama dengan GAS lama
const OLD_GAS_URL = 'https://script.google.com/macros/s/AKfycbyPAhX_Kf7oT9NOjLObbfyH5hBuhqxjVFSP_VL8WWUinHCytEncjIhJKRLdGxsnq2q5/exec';

const SHEET_HARGA = 'HargaJasa';
const HARGA_HEAD  = ['nama_bank', 'harga_crflm', 'updated_at'];
const SHEET_PARAM = 'ParamKalkulasi';
const PARAM_KEYS  = ['gaji_rata2', 'sewa_mobil', 'biaya_mesin_hitung', 'biaya_mesin_sortir'];
const PARAM_HEAD  = ['id_sentra', 'nama_sentra'].concat(PARAM_KEYS).concat(['updated_at']);
const DEFAULT_ID  = 'DEFAULT';
const TOKEN_CACHE_SEC = 120;

/* ---------------- SETUP (jalankan sekali dari editor) ---------------- */
function setupKalkulasi() {
  ensureSheet_(SHEET_HARGA, HARGA_HEAD);
  const sp = ensureSheet_(SHEET_PARAM, PARAM_HEAD);
  if (sp.getLastRow() < 2) sp.getRange(2, 1, 1, PARAM_HEAD.length).setValues([[DEFAULT_ID, 'Default semua COU', 0, 0, 0, 0, new Date().toISOString()]]);
  seedHargaJasa();
  Logger.log('Setup selesai. Isi kolom harga_crflm di sheet ' + SHEET_HARGA + ' atau lewat halaman Kalkulasi.');
}

/** Menambahkan nama bank dari sheet Kelolaan ke HargaJasa (harga dikosongkan). Aman dijalankan berulang. */
function seedHargaJasa() {
  const sh = ensureSheet_(SHEET_HARGA, HARGA_HEAD);
  const have = {};
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) { have[bankKey_(r[0])] = 1; });
  const add = [];
  readBankNames_().forEach(function (b) { if (!have[bankKey_(b)]) { have[bankKey_(b)] = 1; add.push([b, '', '']); } });
  if (add.length) sh.getRange(Math.max(sh.getLastRow(), 1) + 1, 1, add.length, 3).setValues(add);
  Logger.log('Bank baru ditambahkan ke ' + SHEET_HARGA + ': ' + add.length);
}

/* ---------------- ENDPOINT ---------------- */
function doGet(e) {
  try {
    requireAuth_(e && e.parameter && e.parameter.token);
    return json_(buildPayload_());
  } catch (err) {
    return errJson_(err);
  }
}

function doPost(e) {
  let body;
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (err) { return json_({ ok: false, error: 'Format permintaan tidak valid' }); }
  try { requireAuth_(body.token); } catch (err) { return errJson_(err); }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    if (body.action === 'harga_save') return json_({ ok: true, result: saveHarga_(body) });
    if (body.action === 'param_save') return json_({ ok: true, result: saveParam_(body) });
    throw new Error('Aksi tidak dikenal');
  } catch (err) {
    return errJson_(err);
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

/* ---------------- AUTH (token diverifikasi ke GAS lama) ---------------- */
function authError_() { const e = new Error('Sesi berakhir, silakan login kembali'); e.code = 'AUTH'; return e; }

function errJson_(err) {
  const o = { ok: false, error: String(err && err.message || err) };
  if (err && err.code) o.code = err.code;
  return json_(o);
}

function requireAuth_(token) {
  token = String(token || '');
  if (!token) throw authError_();
  const cache = CacheService.getScriptCache();
  const key = 'ok_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token));
  if (cache.get(key)) return;
  if (!OLD_GAS_URL) throw new Error('OLD_GAS_URL belum diisi di Code_GAS_kalkulasi.gs');

  const url = OLD_GAS_URL + (OLD_GAS_URL.indexOf('?') >= 0 ? '&' : '?') + 'action=pjpur&token=' + encodeURIComponent(token) + '&_=' + Date.now();
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
  let j;
  try { j = JSON.parse(res.getContentText()); } catch (_) { throw new Error('Gagal memverifikasi sesi ke GAS utama (respons bukan JSON)'); }
  if (!j || j.code === 'AUTH') throw authError_();   // selain AUTH (mis. sheet pjpur kosong) = token sah
  cache.put(key, '1', TOKEN_CACHE_SEC);
}

/* ---------------- UTIL ---------------- */
function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

let SS_CACHE_ = null;
function ss_() { return SS_CACHE_ || (SS_CACHE_ = SpreadsheetApp.openById(DATA_SS_ID)); }

// cari sheet tanpa peduli huruf besar/kecil & spasi; TIDAK membuat sheet baru
function findSheet_(name) {
  let sh = ss_().getSheetByName(name);
  if (!sh) {
    const want = String(name).trim().toLowerCase();
    sh = ss_().getSheets().filter(function (x) { return x.getName().trim().toLowerCase() === want; })[0] || null;
  }
  return sh;
}
function ensureSheet_(name, head) {
  let sh = findSheet_(name);
  if (!sh) sh = ss_().insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#0c1322').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  }
  return sh;
}

function normHdr_(h) { return String(h == null ? '' : h).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''); }
function normName_(v) { return String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ').replace(/^cou\s+/, ''); }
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

// nama bank: sama dengan GAS lama supaya "MAN DIRI" = "Mandiri"
const BANK_NAMES = { mandiri: 'Mandiri', danamon: 'Danamon', maybank: 'Maybank', bukopin: 'Bukopin', muamalat: 'Muamalat',
  sulselbar: 'Sulselbar', kaltim: 'Kaltim', shinhan: 'Shinhan', ganesha: 'Ganesha', cimb: 'CIMB Niaga', cimbniaga: 'CIMB Niaga',
  jatim: 'Jatim', panin: 'Panin', woori: 'Woori', hana: 'Hana', sumut: 'Sumut', arthagraha: 'Artha Graha', megasyariah: 'Mega Syariah', brk: 'BRK', bankmas: 'Bank MAS' };
function bankKey_(v) { const k = String(v == null ? '' : v).toLowerCase().replace(/\s+/g, ''); return k === 'cimbniaga' ? 'cimb' : k; }
function cleanBank_(v) {
  const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return BANK_NAMES[t.toLowerCase().replace(/\s+/g, '')] || t;
}
const SKIP_ROW_ = /^(total|jumlah|grand total|sub ?total|rata)/i;

// baca sheet berheader -> array objek (kunci header dinormalisasi). Sheet tidak ada -> []
function readObjs_(name) {
  const sh = findSheet_(name);
  if (!sh) return [];
  const v = sh.getDataRange().getValues();
  if (v.length < 2) return [];
  const h = v[0].map(normHdr_);
  return v.slice(1)
    .filter(function (r) { return r.some(function (c) { return c !== ''; }); })
    .map(function (r) {
      const o = {}; h.forEach(function (k, i) { if (k) o[k] = r[i]; });
      if (o.id === undefined && o.id_sentra !== undefined) o.id = o.id_sentra;
      if (o.id_sentra === undefined && o.id !== undefined) o.id_sentra = o.id;
      return o;
    });
}

/* Relasi antar sheet: id_sentra = Sentra.id (primary key).
   Aturan sama dengan GAS lama (agar angkanya identik dengan dashboard): nama sentra dicocokkan lebih dulu,
   ID dipakai bila nama di sheet itu mirip dengan nama di sheet Sentra (penomoran ID antar sheet bisa berbeda). */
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

/* ---------------- BACA DATA RELASI ---------------- */
function readBankNames_() {
  const sh = findSheet_('Kelolaan');
  if (!sh) return [];
  const v = sh.getDataRange().getValues();
  if (!v.length) return [];
  const h = v[0].map(function (x) { return String(x).trim(); });
  const seen = {}, out = [];
  const add = function (n) { const k = bankKey_(n); if (k && !seen[k]) { seen[k] = 1; out.push(cleanBank_(n)); } };
  const iBank = h.map(function (x) { return x.toLowerCase(); }).indexOf('nama_bank');
  if (iBank >= 0) v.slice(1).forEach(function (r) { add(r[iBank]); });
  else for (var c = 2; c < h.length; c++) add(h[c]);
  return out;
}

// { [id sentra]: { [bankKey]: { bank, jumlah } } }   (format horizontal: A=id, B=nama, C..=bank; format panjang: kolom nama_bank)
function readKelolaanMap_(byId, byName) {
  const out = {}, sh = findSheet_('Kelolaan');
  if (!sh) return out;
  const v = sh.getDataRange().getValues();
  if (v.length < 2) return out;
  const h = v[0].map(function (x) { return String(x).trim(); });
  const hn = h.map(normHdr_);
  const put = function (s, bank, val) {
    if (!(val > 0)) return;
    const k = bankKey_(bank); if (!k) return;
    const m = out[s.id] = out[s.id] || {};
    if (!m[k]) m[k] = { bank: cleanBank_(bank), jumlah: 0 };
    m[k].jumlah += val;
  };
  const iBank = hn.indexOf('nama_bank');
  if (iBank >= 0) {                                   // format panjang
    const iId = Math.max(hn.indexOf('id_sentra'), hn.indexOf('id')), iNm = hn.indexOf('nama_sentra'), iJ = hn.indexOf('jumlah_kelolaan');
    v.slice(1).forEach(function (r) {
      const a = String(r[iId < 0 ? 0 : iId] == null ? '' : r[iId < 0 ? 0 : iId]).trim(), b = iNm >= 0 ? String(r[iNm] == null ? '' : r[iNm]).trim() : '';
      if ((!a && !b) || SKIP_ROW_.test(a) || SKIP_ROW_.test(b)) return;
      const s = matchSentra_(a, b, byId, byName);
      if (s) put(s, r[iBank], toNum_(r[iJ]));
    });
    return out;
  }
  v.slice(1).forEach(function (r) {                    // format horizontal
    const a = String(r[0] == null ? '' : r[0]).trim(), b = String(r[1] == null ? '' : r[1]).trim();
    if ((!a && !b) || SKIP_ROW_.test(a) || SKIP_ROW_.test(b)) return;
    const s = matchSentra_(a, b, byId, byName);
    if (!s) return;                                    // sentra tidak ada di sheet Sentra -> tidak bisa dipilih
    for (var c = 2; c < h.length; c++) if (h[c]) put(s, h[c], toNum_(r[c]));
  });
  return out;
}

// Personil: kolom D..O = jumlah pegawai per posisi (sama dengan GAS lama). { [id]: { total, posisi:[{k,l,v}] } }
const PERS_FIRST = 3, PERS_LAST = 14;
function colLetter_(i) { var s = ''; i++; while (i > 0) { var m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function readPersonilMap_(byId, byName) {
  const out = {}, sh = findSheet_('Personil');
  if (!sh || sh.getLastRow() < 2) return out;
  const h = sh.getRange(1, 1, 1, PERS_LAST + 1).getValues()[0];
  const cols = [], used = {};
  for (var c = PERS_FIRST; c <= PERS_LAST; c++) {
    const label = String(h[c] == null ? '' : h[c]).replace(/\s+/g, ' ').trim() || ('Kolom ' + colLetter_(c));
    var k = normHdr_(label) || ('kolom_' + colLetter_(c).toLowerCase());
    if (used[k]) k = k + '_' + colLetter_(c).toLowerCase();
    used[k] = 1;
    cols.push({ c: c, k: k, l: label });
  }
  const v = sh.getRange(2, 1, sh.getLastRow() - 1, PERS_LAST + 1).getValues();
  v.forEach(function (r) {
    const a = String(r[0] == null ? '' : r[0]).trim(), b = String(r[1] == null ? '' : r[1]).trim();
    if ((!a && !b) || SKIP_ROW_.test(a) || SKIP_ROW_.test(b)) return;
    const s = matchSentra_(a, b, byId, byName);
    if (!s) return;
    const posisi = cols.map(function (x) { return { k: x.k, l: x.l, v: Math.max(0, toNum_(r[x.c])) }; });
    if (out[s.id]) out[s.id].posisi.forEach(function (x, i) { x.v += posisi[i].v; });
    else out[s.id] = { posisi: posisi };
  });
  Object.keys(out).forEach(function (id) {
    out[id].posisi = out[id].posisi.filter(function (x) { return x.v > 0; });
    out[id].total = out[id].posisi.reduce(function (a, x) { return a + x.v; }, 0);
  });
  return out;
}

// Infrastruktur: header dicari lewat nama (urutan kolom bebas). { [id]: {mobil_cr_flm, mobil_cit, mesin_hitung, mesin_sortir} }
const INFRA_KEYS = ['mobil_cr_flm', 'mobil_cit', 'mesin_hitung', 'mesin_sortir'];
const INFRA_ALIAS = {
  mobil_cr_flm: ['mobil_cr_flm', 'mobil_crflm', 'mobil_cr', 'mobil_flm'],
  mobil_cit:    ['mobil_cit', 'mobilcit', 'mobil_cit_'],
  mesin_hitung: ['mesin_hitung', 'mesinhitung'],
  mesin_sortir: ['mesin_sortir', 'mesinsortir']
};
function readInfraMap_(byId, byName) {
  const out = {}, sh = findSheet_('Infrastruktur');
  if (!sh || sh.getLastRow() < 2) return out;
  const lastC = Math.max(sh.getLastColumn(), 1);
  const hdr = sh.getRange(1, 1, 1, lastC).getValues()[0].map(normHdr_);
  const col = function (names) { for (var q = 0; q < names.length; q++) { const x = hdr.indexOf(names[q]); if (x >= 0) return x; } return -1; };
  var cid = col(['id_sentra', 'id']), cnm = col(['nama_sentra', 'nama']);
  if (cid < 0) cid = 0;
  if (cnm < 0) cnm = 1;
  const ck = {};
  INFRA_KEYS.forEach(function (k) { ck[k] = col(INFRA_ALIAS[k]); });
  const exactOf = {};
  sh.getRange(2, 1, sh.getLastRow() - 1, lastC).getValues().forEach(function (r) {
    const a = String(r[cid] == null ? '' : r[cid]).trim(), b = String(r[cnm] == null ? '' : r[cnm]).trim();
    if ((!a && !b) || SKIP_ROW_.test(a) || SKIP_ROW_.test(b)) return;
    const s = matchSentra_(a, b, byId, byName);
    if (!s) return;
    const exact = !!normName_(b) && normName_(b) === normName_(s.nama_sentra);
    if (out[s.id] && (exactOf[s.id] || !exact)) return;   // kecocokan nama persis diutamakan; selain itu baris pertama
    const vals = {};
    INFRA_KEYS.forEach(function (k) { vals[k] = ck[k] >= 0 ? Math.max(0, toNum_(r[ck[k]])) : 0; });
    out[s.id] = vals; exactOf[s.id] = exact;
  });
  return out;
}

function readHarga_() {
  const out = {};
  readObjs_(SHEET_HARGA).forEach(function (r) {
    const k = bankKey_(r.nama_bank); if (!k) return;
    out[k] = { bank: cleanBank_(r.nama_bank), harga: Math.max(0, toNum_(r.harga_crflm)) };
  });
  return out;
}

function readParam_() {
  const out = {};
  readObjs_(SHEET_PARAM).forEach(function (r) {
    const id = String(r.id_sentra == null ? '' : r.id_sentra).trim();
    if (!id) return;
    const o = {}; PARAM_KEYS.forEach(function (k) { o[k] = Math.max(0, toNum_(r[k])); });
    out[id.toUpperCase()] = o;   // kunci huruf besar: 'DEFAULT' atau id sentra
  });
  return out;
}

/* ---------------- PAYLOAD UNTUK HALAMAN KALKULASI ---------------- */
function buildPayload_() {
  const sentra = readObjs_('Sentra').filter(function (s) { return s.nama_sentra || s.id; });
  const byId = {}, byName = {};
  sentra.forEach(function (s) { byId[String(s.id).trim().toUpperCase()] = s; byName[normName_(s.nama_sentra)] = s; });

  const kel = readKelolaanMap_(byId, byName), per = readPersonilMap_(byId, byName), inf = readInfraMap_(byId, byName);
  const cou = [], kelolaan = {}, personil = {}, infra = {};
  sentra.forEach(function (s) {
    const id = s.id;
    cou.push({
      id: id, nama: s.nama_sentra, divisi: String(s.divisi || '').trim().replace(/^opr\W*(\d)/i, 'Opr $1'),
      region: parseInt(String(s.region == null ? '' : s.region).replace(/\D/g, ''), 10) || 0,
      kota: s.kota || '', kantor: String(s.kantor || s.tipe_kantor || s.jenis_kantor || '').trim()
    });
    kelolaan[id] = Object.keys(kel[id] || {}).map(function (k) { return { key: k, bank: kel[id][k].bank, jumlah: kel[id][k].jumlah }; })
      .sort(function (a, b) { return b.jumlah - a.jumlah; });
    personil[id] = per[id] || { total: 0, posisi: [] };
    infra[id] = inf[id] || { mobil_cr_flm: 0, mobil_cit: 0, mesin_hitung: 0, mesin_sortir: 0 };
  });
  cou.sort(function (a, b) { return (a.region || 99) - (b.region || 99) || String(a.nama).localeCompare(String(b.nama)); });
  const param = readParam_();
  param[DEFAULT_ID] = param[DEFAULT_ID] || { gaji_rata2: 0, sewa_mobil: 0, biaya_mesin_hitung: 0, biaya_mesin_sortir: 0 };
  return { ok: true, cou: cou, kelolaan: kelolaan, personil: personil, infra: infra, harga: readHarga_(), param: param, ts: new Date().toISOString() };
}

/* ---------------- SIMPAN ---------------- */
// harga_save : { items:[{ nama_bank, harga }] }  -> upsert per bank di sheet HargaJasa
function saveHarga_(b) {
  const items = (b.items || []).map(function (r) {
    const n = Number(r && r.harga);
    if (!isFinite(n) || n < 0) throw new Error('Harga ' + (r && r.nama_bank) + ' tidak valid');
    return { bank: cleanBank_(r && r.nama_bank), harga: n };
  }).filter(function (r) { return r.bank; });
  if (!items.length) throw new Error('Tidak ada harga untuk disimpan');

  const sh = ensureSheet_(SHEET_HARGA, HARGA_HEAD);
  const last = sh.getLastRow();
  const rowOf = {};
  if (last > 1) sh.getRange(2, 1, last - 1, 1).getValues().forEach(function (r, i) { rowOf[bankKey_(r[0])] = i + 2; });
  const now = new Date().toISOString();
  var next = Math.max(last, 1) + 1;
  items.forEach(function (it) {
    const k = bankKey_(it.bank);
    const row = rowOf[k] || next++;
    sh.getRange(row, 1, 1, 3).setValues([[it.bank, it.harga, now]]);
    rowOf[k] = row;
  });
  return { saved: items.length };
}

// param_save : { id_sentra | "DEFAULT", gaji_rata2, sewa_mobil, biaya_mesin_hitung, biaya_mesin_sortir }
function saveParam_(b) {
  const rawId = String(b.id_sentra || '').trim();
  if (!rawId) throw new Error('id_sentra wajib diisi');
  const isDef = rawId.toUpperCase() === DEFAULT_ID;
  var id = DEFAULT_ID, nama = 'Default semua COU';
  if (!isDef) {
    const s = readObjs_('Sentra').filter(function (r) { return String(r.id).trim().toUpperCase() === rawId.toUpperCase(); })[0];
    if (!s) throw new Error('Sentra ' + rawId + ' tidak ditemukan di sheet Sentra');
    id = String(s.id).trim(); nama = s.nama_sentra;
  }
  const vals = PARAM_KEYS.map(function (k) {
    const n = Number(b[k]);
    if (b[k] !== undefined && b[k] !== '' && (!isFinite(n) || n < 0)) throw new Error('Nilai ' + k + ' tidak valid');
    return Math.max(0, n || 0);
  });
  const sh = ensureSheet_(SHEET_PARAM, PARAM_HEAD);
  const last = sh.getLastRow();
  var row = -1;
  if (last > 1) {
    const ids = sh.getRange(2, 1, last - 1, 1).getValues();
    for (var i = 0; i < ids.length; i++) if (String(ids[i][0]).trim().toUpperCase() === id.toUpperCase()) { row = i + 2; break; }
  }
  if (row < 0) row = Math.max(last, 1) + 1;
  sh.getRange(row, 1, 1, PARAM_HEAD.length).setValues([[id, nama].concat(vals).concat([new Date().toISOString()])]);
  return { id_sentra: id };
}

/* ---------------- DIAGNOSA ---------------- */
/** Jalankan dari editor lalu lihat View > Logs. Menampilkan data relasi per COU. */
function cekKalkulasi() {
  const p = buildPayload_();
  Logger.log('COU: ' + p.cou.length + ' | bank berharga: ' + Object.keys(p.harga).length);
  p.cou.slice(0, 15).forEach(function (c) {
    const k = p.kelolaan[c.id], tot = k.reduce(function (a, r) { return a + r.jumlah; }, 0);
    const rev = k.reduce(function (a, r) { return a + r.jumlah * ((p.harga[r.key] || {}).harga || 0); }, 0);
    Logger.log(c.id + ' ' + c.nama + ' | bank ' + k.length + ', kelolaan ' + tot + ', revenue ' + rev +
      ' | SDM ' + p.personil[c.id].total + ' | infra ' + JSON.stringify(p.infra[c.id]));
  });
}
