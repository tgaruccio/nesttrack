// NestTrack: unlock locked PDFs before pdf-lib reads them.
//
// Some forms programs (zipForm / Lone Wolf and others) save PDFs with a "no editing" lock: they open
// without a password, but every part of the file is encrypted. pdf-lib can't read encrypted files, so
// a signed copy made from one came out broken ("Failed to load"). This takes the lock off first, so
// everything after works on an ordinary PDF and nothing NestSign makes is ever locked.
//
// It only acts on files that open without a password (the usual case). A file that needs a password
// to open can't be unlocked here and gets a clear message instead. A file with no lock is untouched.
(function () {
  'use strict';

  // ── MD5 (needed by the PDF lock; the browser has no built-in one) ──
  function md5(bytes) {
    var K = new Int32Array(64), S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    for (var i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    var n = bytes.length, total = ((n + 8) >>> 6) + 1, words = new Int32Array(total * 16);
    for (i = 0; i < n; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    words[n >> 2] |= 0x80 << ((n % 4) * 8);
    words[total * 16 - 2] = (n * 8) | 0; words[total * 16 - 1] = Math.floor(n / 536870912) | 0;
    var a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
    for (var blk = 0; blk < total * 16; blk += 16) {
      var A = a0, B = b0, C = c0, D = d0;
      for (var j = 0; j < 64; j++) {
        var F, g, r = j >> 4;
        if (r === 0) { F = (B & C) | (~B & D); g = j; }
        else if (r === 1) { F = (D & B) | (~D & C); g = (5 * j + 1) % 16; }
        else if (r === 2) { F = B ^ C ^ D; g = (3 * j + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * j) % 16; }
        var t = D; D = C; C = B;
        var x = (A + F + K[j] + words[blk + g]) | 0, s = S[r * 4 + (j % 4)];
        B = (B + ((x << s) | (x >>> (32 - s)))) | 0; A = t;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    var out = new Uint8Array(16), v = [a0, b0, c0, d0];
    for (i = 0; i < 4; i++) for (j = 0; j < 4; j++) out[i * 4 + j] = (v[i] >>> (j * 8)) & 255;
    return out;
  }
  function rc4(key, data) {
    var S = new Uint8Array(256), i, j = 0, t;
    for (i = 0; i < 256; i++) S[i] = i;
    for (i = 0; i < 256; i++) { j = (j + S[i] + key[i % key.length]) & 255; t = S[i]; S[i] = S[j]; S[j] = t; }
    var out = new Uint8Array(data.length); i = 0; j = 0;
    for (var k = 0; k < data.length; k++) {
      i = (i + 1) & 255; j = (j + S[i]) & 255; t = S[i]; S[i] = S[j]; S[j] = t;
      out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
    }
    return out;
  }
  function cat() { var n = 0, i; for (i = 0; i < arguments.length; i++) n += arguments[i].length;
    var o = new Uint8Array(n), p = 0; for (i = 0; i < arguments.length; i++) { o.set(arguments[i], p); p += arguments[i].length; } return o; }
  function eq(a, b, n) { for (var i = 0; i < n; i++) if (a[i] !== b[i]) return false; return true; }
  var subtle = (typeof crypto !== 'undefined' && crypto.subtle) || null;
  // AES-CBC decrypt with no padding: add one crafted block so the browser's padding check always passes.
  async function aesNoPad(keyBytes, iv, data) {
    if (!data.length) return new Uint8Array(0);
    var k = await subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt', 'decrypt']);
    var last = data.slice(data.length - 16), pad = new Uint8Array(16).fill(16);
    var extra = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: last }, k, pad)).slice(0, 16);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv: iv }, k, cat(data, extra)));
  }
  async function aesDecrypt(keyBytes, data) {   // PDF AES: 16-byte IV, then the data, PKCS#5 padded
    if (data.length < 32 || data.length % 16) return data.length < 16 ? new Uint8Array(0) : data.slice(16);
    var p = await aesNoPad(keyBytes, data.slice(0, 16), data.slice(16));
    var n = p[p.length - 1];
    if (n >= 1 && n <= 16 && p.length >= n) { for (var i = 1; i <= n; i++) if (p[p.length - i] !== n) return p; return p.slice(0, p.length - n); }
    return p;
  }
  async function inflate(b) {
    var ds = new DecompressionStream('deflate'), w = ds.writable.getWriter(); w.write(b); w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
  async function sha(alg, b) { return new Uint8Array(await subtle.digest(alg, b)); }
  // PDF 2.0 password hash (revision 6, "algorithm 2.B").
  async function hash6(pw, salt, udata) {
    var K = await sha('SHA-256', cat(pw, salt, udata)), round = 0, E;
    while (true) {
      var k1 = cat(pw, K, udata), rep = new Uint8Array(k1.length * 64);
      for (var i = 0; i < 64; i++) rep.set(k1, i * k1.length);
      var key = await subtle.importKey('raw', K.slice(0, 16), 'AES-CBC', false, ['encrypt']);
      E = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: K.slice(16, 32) }, key, rep)).slice(0, rep.length);
      var sum = 0; for (i = 0; i < 16; i++) sum += E[i];
      var m = sum % 3;
      K = await sha(m === 0 ? 'SHA-256' : m === 1 ? 'SHA-384' : 'SHA-512', E);
      round++;
      if (round >= 64 && E[E.length - 1] <= round - 32) break;
    }
    return K.slice(0, 32);
  }

  // ── Reading the file as text (latin1 keeps every byte) ──
  function toStr(u8) { var s = '', CH = 0x8000; for (var i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH)); return s; }
  function toBytes(str) { var u = new Uint8Array(str.length); for (var i = 0; i < str.length; i++) u[i] = str.charCodeAt(i) & 255; return u; }
  function hexBytes(h) { h = h.replace(/[^0-9a-fA-F]/g, ''); if (h.length % 2) h += '0'; var u = new Uint8Array(h.length / 2); for (var i = 0; i < u.length; i++) u[i] = parseInt(h.substr(i * 2, 2), 16); return u; }
  function toHex(u) { var s = ''; for (var i = 0; i < u.length; i++) s += (u[i] < 16 ? '0' : '') + u[i].toString(16); return s; }
  // A literal string "(...)" starting at i: its bytes and where it ends.
  function litStr(s, i) {
    var depth = 1, j = i + 1, out = [], L = s.length;
    var esc = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
    while (j < L && depth) {
      var c = s[j];
      if (c === '\\') {
        var nx = s[j + 1];
        if (esc[nx] !== undefined) { out.push(esc[nx]); j += 2; }
        else if (nx >= '0' && nx <= '7') { var k = j + 1, oc = ''; while (k < L && oc.length < 3 && s[k] >= '0' && s[k] <= '7') oc += s[k++]; out.push(parseInt(oc, 8) & 255); j = k; }
        else if (nx === '\r') { j += (s[j + 2] === '\n') ? 3 : 2; }
        else if (nx === '\n') { j += 2; }
        else { if (nx !== undefined) out.push(nx.charCodeAt(0) & 255); j += 2; }
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (!depth) { j++; break; } }
      out.push(c.charCodeAt(0) & 255); j++;
    }
    return { bytes: new Uint8Array(out), end: j };
  }
  // Copy an object's text, decrypting every string in it (written back as hex).
  async function decStrings(body, dec) {
    var out = '', i = 0, L = body.length;
    while (i < L) {
      var c = body[i];
      if (c === '%') { var e = body.indexOf('\n', i); if (e < 0) e = L; out += body.slice(i, e); i = e; }
      else if (c === '/') { var j = i + 1; while (j < L && !/[\s\/\[\]<>(){}%]/.test(body[j])) j++; out += body.slice(i, j); i = j; }
      else if (c === '(') { var r = litStr(body, i); out += '<' + toHex(await dec(r.bytes)) + '>'; i = r.end; }
      else if (c === '<' && body[i + 1] !== '<') { var h = body.indexOf('>', i); if (h < 0) h = L; out += '<' + toHex(await dec(hexBytes(body.slice(i + 1, h)))) + '>'; i = h + 1; }
      else if (c === '<') { out += '<<'; i += 2; }
      else { out += c; i++; }
    }
    return out;
  }
  function dictVal(d, key) {   // the raw text of a simple value in a dictionary
    var m = new RegExp('\\/' + key + '(?![A-Za-z0-9])\\s*(\\d+\\s+\\d+\\s+R|\\/[A-Za-z0-9]+|-?\\d+(?:\\.\\d+)?|<[0-9a-fA-F\\s]*>|\\(|true|false)').exec(d);
    if (!m) return null;
    if (m[1] === '(') { var st = m.index + m[0].length - 1; return { str: litStr(d, st).bytes }; }
    if (m[1][0] === '<') return { str: hexBytes(m[1].slice(1, -1)) };
    return m[1];
  }

  async function unlock(input) {
    var u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    var s = toStr(u8);
    // Locked? The lock is named in the file's trailer (a trailer dictionary or an xref stream).
    var em = /\/Encrypt\s+(\d+)\s+(\d+)\s+R/.exec(s);
    if (!em || !subtle) return u8;
    var encNum = +em[1];

    // ── 1. Every object in the file, in order (stream data is skipped over, never searched) ──
    var objs = {}, order = [], re = /(\d+)\s+(\d+)\s+obj\b/g, m, smallInts = {};
    var pre = /(\d+)\s+(\d+)\s+obj\s*(\d+)\s*endobj/g; while ((m = pre.exec(s))) smallInts[m[1]] = +m[3];
    while ((m = re.exec(s))) {
      var num = +m[1], gen = +m[2], bs = m.index + m[0].length;
      var endo = s.indexOf('endobj', bs); if (endo < 0) break;
      var sm = /\bstream(\r\n|\n|\r)/.exec(s.slice(bs, endo + 1)), o = { num: num, gen: gen };
      if (sm && s.slice(bs, bs + sm.index).indexOf('<<') >= 0) {
        o.dict = s.slice(bs, bs + sm.index);
        var ds = bs + sm.index + sm[0].length, lv = dictVal(o.dict, 'Length'), len = null;
        if (lv && /^\d+$/.test(lv)) len = +lv;
        else if (lv && / R$/.test(lv)) { var rn = lv.split(/\s+/)[0]; if (smallInts[rn] !== undefined) len = smallInts[rn]; }
        var es = (len !== null && s.slice(ds + len, ds + len + 12).indexOf('endstream') >= 0) ? ds + len : s.indexOf('endstream', ds);
        if (es < 0) break;
        var de = es; if (len === null) { while (de > ds && (s[de - 1] === '\n' || s[de - 1] === '\r')) de--; }
        o.data = u8.subarray(ds, de);
        endo = s.indexOf('endobj', es);
        if (endo < 0) endo = es + 9;
      } else o.body = s.slice(bs, endo);
      if (!objs[num]) order.push(num);
      objs[num] = o;                         // a later copy (an update) replaces an earlier one
      re.lastIndex = endo + 6;
    }

    // ── 2. The lock itself ──
    var E = objs[encNum]; if (!E) return u8;
    var ed = E.body || E.dict || '';
    // Top-level values only: the crypt filter dictionaries inside have their own /Length.
    var top = ed.replace(/^[\s\S]*?<</, '').replace(/>>[^>]*$/, ''), prevTop;
    do { prevTop = top; top = top.replace(/<<(?:(?!<<|>>)[\s\S])*>>/g, ' '); } while (top !== prevTop);
    if (!/\/Filter\s*\/Standard/.test(ed)) throw lockedError('This PDF uses a kind of lock NestSign can\u2019t open.');
    var V = +(dictVal(top, 'V') || 0), R = +(dictVal(top, 'R') || 2), P = +(dictVal(top, 'P') || 0);
    var O = (dictVal(ed, 'O') || {}).str, U = (dictVal(ed, 'U') || {}).str;
    var keyLen = V === 1 ? 5 : Math.round(+(dictVal(top, 'Length') || 40) / 8);
    var encMeta = !/\/EncryptMetadata\s+false/.test(ed);
    var idm = /\/ID\s*\[\s*<([0-9a-fA-F\s]*)>/.exec(s), ID = idm ? hexBytes(idm[1]) : new Uint8Array(0);
    if (!O || !U) throw lockedError('This PDF\u2019s lock is damaged.');
    // Which method the streams and strings use (V4/V5 name it in a "crypt filter").
    var stmM = 'RC4', strM = 'RC4';
    if (V >= 4) {
      var cfm = function (name) { if (!name || name === 'Identity') return 'none';
        var mm = new RegExp('\\/' + name + '\\s*<<[^>]*\\/CFM\\s*\\/(\\w+)').exec(ed); var t = mm ? mm[1] : 'V2';
        return t === 'AESV2' ? 'AES128' : t === 'AESV3' ? 'AES256' : t === 'None' ? 'none' : 'RC4'; };
      var sf = dictVal(top, 'StmF'), rf = dictVal(top, 'StrF');
      stmM = cfm(sf ? String(sf).replace('/', '') : 'Identity'); strM = cfm(rf ? String(rf).replace('/', '') : 'Identity');
      if (V === 4 && stmM === 'AES256') stmM = 'AES128';
    }
    var PAD = hexBytes('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A'), fileKey;
    if (R <= 4) {
      var p4 = new Uint8Array([P & 255, (P >> 8) & 255, (P >> 16) & 255, (P >>> 24) & 255]);
      var h = md5(cat(PAD, O.subarray(0, 32), p4, ID, (R >= 4 && !encMeta) ? new Uint8Array([255, 255, 255, 255]) : new Uint8Array(0)));
      if (R >= 3) for (var it = 0; it < 50; it++) h = md5(h.subarray(0, keyLen));
      fileKey = h.subarray(0, keyLen);
      // It must open with no password; otherwise it needs one we don't have.
      var ok;
      if (R === 2) ok = eq(rc4(fileKey, PAD), U, 32);
      else { var x = rc4(fileKey, md5(cat(PAD, ID))); for (var q = 1; q <= 19; q++) { var kq = fileKey.map(function (b) { return b ^ q; }); x = rc4(kq, x); } ok = eq(x, U, 16); }
      if (!ok) throw lockedError('This PDF needs a password to open. Open it, save a copy without a password, and upload that.', true);
    } else {
      var UE = (dictVal(ed, 'UE') || {}).str, empty = new Uint8Array(0);
      var vh = R >= 6 ? await hash6(empty, U.subarray(32, 40), empty) : await sha('SHA-256', U.subarray(32, 40));
      if (!eq(vh, U, 32)) throw lockedError('This PDF needs a password to open. Open it, save a copy without a password, and upload that.', true);
      var ik = R >= 6 ? await hash6(empty, U.subarray(40, 48), empty) : await sha('SHA-256', U.subarray(40, 48));
      fileKey = await aesNoPad(ik, new Uint8Array(16), UE.subarray(0, 32));
      stmM = stmM === 'none' ? 'none' : 'AES256'; strM = strM === 'none' ? 'none' : 'AES256';
    }
    function objKey(o, aes) {
      if (R >= 5) return fileKey;
      var k = md5(cat(fileKey, new Uint8Array([o.num & 255, (o.num >> 8) & 255, (o.num >> 16) & 255, o.gen & 255, (o.gen >> 8) & 255]), aes ? new Uint8Array([0x73, 0x41, 0x6c, 0x54]) : new Uint8Array(0)));
      return k.subarray(0, Math.min(keyLen + 5, 16));
    }
    function decryptor(o, method) {
      if (method === 'none') return function (b) { return b; };
      var aes = method !== 'RC4', k = objKey(o, aes);
      return aes ? function (b) { return aesDecrypt(k, b); } : function (b) { return rc4(k, b); };
    }

    // Objects packed inside compressed object streams: unlock the stream, then lift each object out
    // so the new file lists every object on its own (any PDF reader can then find them).
    var packed = [];
    for (var pi = 0; pi < order.length; pi++) {
      var os = objs[order[pi]];
      if (!os.data || !/\/Type\s*\/ObjStm/.test(os.dict) || !/\/Filter\s*\/FlateDecode/.test(os.dict) || /\/DecodeParms/.test(os.dict)) continue;
      try {
        var raw2 = await inflate(await decryptor(os, stmM)(os.data)), rs = toStr(raw2);
        var N = +(dictVal(os.dict, 'N') || 0), First = +(dictVal(os.dict, 'First') || 0);
        var hdr = rs.slice(0, First).trim().split(/\s+/).map(Number), got = [];
        for (var k2 = 0; k2 < N; k2++) {
          var on = hdr[2 * k2], off = hdr[2 * k2 + 1], end2 = k2 + 1 < N ? hdr[2 * k2 + 3] : rs.length - First;
          if (isNaN(on) || isNaN(off)) throw new Error('bad header');
          got.push({ num: on, gen: 0, body: rs.slice(First + off, First + end2), plain: true });
        }
        os.lifted = true;
        got.forEach(function (g) { if (!objs[g.num] || objs[g.num].plain) { if (!objs[g.num]) packed.push(g.num); objs[g.num] = g; } });
      } catch (e) { os.lifted = false; }
    }
    order = order.concat(packed);

    // ── 3. Write the file again, unlocked ──
    var trailerSrc = null, parts = [], offsets = {}, pos = 0, maxNum = 0;
    function put(str) { var b = typeof str === 'string' ? toBytes(str) : str; parts.push(b); pos += b.length; }
    put('%PDF-1.7\n%\u00e2\u00e3\u00cf\u00d3\n');
    for (var oi = 0; oi < order.length; oi++) {
      var ob = objs[order[oi]]; if (ob.num === encNum || ob.lifted) continue;
      if (ob.dict && /\/Type\s*\/XRef/.test(ob.dict)) { trailerSrc = ob.dict; continue; }   // rebuilt below
      maxNum = Math.max(maxNum, ob.num);
      var sdec = ob.plain ? function (b) { return b; } : decryptor(ob, strM);   // packed objects' strings were never encrypted
      offsets[ob.num] = { at: pos, gen: ob.gen };
      if (ob.data) {
        var skip = (/\/Type\s*\/Metadata/.test(ob.dict) && !encMeta) || /\/Crypt\b/.test(ob.dict);
        var data = skip ? ob.data : await decryptor(ob, stmM)(ob.data);
        var dict = await decStrings(ob.dict, sdec);
        dict = dict.replace(/\/Length\s+(\d+\s+\d+\s+R|\d+)/, '/Length ' + data.length);
        put(ob.num + ' ' + ob.gen + ' obj\n' + dict.replace(/\s+$/, '') + '\nstream\n'); put(data); put('\nendstream\nendobj\n');
      } else {
        put(ob.num + ' ' + ob.gen + ' obj\n' + (await decStrings(ob.body, sdec)).replace(/^\s+|\s+$/g, '') + '\nendobj\n');
      }
    }
    // The trailer: the same document root, info and ID, without the lock.
    if (!trailerSrc) { var tm = s.lastIndexOf('trailer'); trailerSrc = tm >= 0 ? s.slice(tm, s.indexOf('startxref', tm) >= 0 ? s.indexOf('startxref', tm) : tm + 2000) : ''; }
    var rootM = /\/Root\s+(\d+\s+\d+\s+R)/.exec(trailerSrc) || /\/Root\s+(\d+\s+\d+\s+R)/.exec(s);
    var infoM = /\/Info\s+(\d+\s+\d+\s+R)/.exec(trailerSrc);
    var idM = /\/ID\s*\[\s*(<[0-9a-fA-F\s]*>)\s*(<[0-9a-fA-F\s]*>)\s*\]/.exec(trailerSrc) || /\/ID\s*\[\s*(<[0-9a-fA-F\s]*>)\s*(<[0-9a-fA-F\s]*>)\s*\]/.exec(s);
    if (!rootM) throw lockedError('This PDF is damaged and could not be opened.');
    var size = maxNum + 1, xref = 'xref\n0 ' + size + '\n0000000000 65535 f \n';
    for (var nn = 1; nn < size; nn++) { var e2 = offsets[nn]; xref += e2 ? (('0000000000' + e2.at).slice(-10) + ' ' + ('00000' + e2.gen).slice(-5) + ' n \n') : '0000000000 00000 f \n'; }
    var xat = pos;
    put(xref + 'trailer\n<< /Size ' + size + ' /Root ' + rootM[1] + (infoM ? ' /Info ' + infoM[1] : '') + (idM ? ' /ID [' + idM[1] + idM[2] + ']' : '') + ' >>\nstartxref\n' + xat + '\n%%EOF\n');
    var out = new Uint8Array(pos), p2 = 0; parts.forEach(function (b) { out.set(b, p2); p2 += b.length; });
    return out;
  }
  function lockedError(msg, needsPassword) { var e = new Error(msg); e.ntLocked = true; e.needsPassword = !!needsPassword; return e; }
  function isLocked(input) { var u8 = input instanceof Uint8Array ? input : new Uint8Array(input); return /\/Encrypt\s+\d+\s+\d+\s+R/.test(toStr(u8)); }

  // Every PDF loaded with pdf-lib on this page goes through unlock first.
  function patch() {
    var P = window.PDFLib; if (!P || !P.PDFDocument || P.PDFDocument.__ntUnlock) return !!(P && P.PDFDocument);
    var orig = P.PDFDocument.load.bind(P.PDFDocument);
    P.PDFDocument.load = async function (bytes, opts) {
      var b = bytes;
      try {
        var raw = typeof bytes === 'string' ? null : (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
        if (raw && isLocked(raw)) b = await unlock(raw);
      } catch (e) { if (e && e.ntLocked) throw e; console.warn('PDF unlock:', e && e.message); b = bytes; }
      return orig(b, opts);
    };
    P.PDFDocument.__ntUnlock = true;
    return true;
  }
  window.NTUnlock = { unlock: unlock, isLocked: isLocked, patch: patch };
  if (!patch()) { var tries = 0, iv = setInterval(function () { if (patch() || ++tries > 200) clearInterval(iv); }, 50); }
})();
