/* NestTrack signing — builds the signed PDF from a signing record.
   Used by both the agent's app (index.html) and the signing page (sign.html), so a
   document comes out the same wherever it is downloaded.
   Fields are fractions of the page as it is displayed (top-left origin); pdf-lib draws in
   points from the bottom-left, so every position is mapped, including rotated pages. */
(function () {
  // One color per role in the standard list, so Buyer 1, Buyer 2, Seller 1, the agents… never share one.
  var COLORS = ['#2563EB', '#7C3AED', '#D97706', '#0891B2', '#DB2777', '#059669', '#DC2626', '#4F46E5', '#65A30D', '#C2410C', '#9333EA', '#0369A1', '#A16207', '#BE185D', '#475569'];
  function roleColor(role, roles) {
    var i = (roles || []).indexOf(role);
    if (i < 0) { var h = 0; String(role || '').split('').forEach(function (c) { h = (h * 31 + c.charCodeAt(0)) | 0; }); i = Math.abs(h); }
    return COLORS[i % COLORS.length];
  }
  // Standard PDF fonts only cover Latin-1; anything else would stop the save.
  function safe(s) {
    return String(s == null ? '' : s)
      .replace(/[\u2018\u2019\u201A\u2032]/g, "'").replace(/[\u201C\u201D\u201E\u2033]/g, '"')
      .replace(/[\u2013\u2014\u2212]/g, '-').replace(/\u2026/g, '...').replace(/\u2022/g, '*')
      .replace(/[\r\t]/g, ' ').replace(/[^\n\x20-\x7E\xA0-\xFF]/g, '?');
  }
  function fmtTime(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }); }
    catch (e) { return new Date(ms).toISOString(); }
  }
  // "NestTrack verified 12/16/26 7:45 PM EST" (initials get just the date and time).
  // fmt: '' date and time, 'd' date only, 't' time only.
  function stamp(ms, short, fmt) {
    var t = '', o = { month: 'numeric', day: 'numeric', year: '2-digit', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    if (fmt === 'd') o = { month: 'numeric', day: 'numeric', year: '2-digit' };
    if (fmt === 't') o = { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    try { t = new Date(ms).toLocaleString('en-US', o).replace(',', ''); }
    catch (e) { t = new Date(ms).toISOString().slice(0, 16).replace('T', ' '); }
    return short ? t : 'NestTrack verified ' + t;
  }
  var TEXTY = { text: 1, number: 1, name: 1, email: 1 };
  // Is this box filled in by a signer (not the agent)?
  function isFill(it) { return !!it.role && (it.kind === 'text' || it.kind === 'number' || it.kind === 'check' || it.kind === 'radio'); }
  function rotMap(R, mw, mh, Dx, Dy) {
    if (R === 90) return { x: Dy, y: Dx, rot: 90 };
    if (R === 180) return { x: mw - Dx, y: Dy, rot: 180 };
    if (R === 270) return { x: mw - Dy, y: mh - Dx, rot: -90 };
    return { x: Dx, y: mh - Dy, rot: 0 };
  }
  function wrap(font, text, size, maxW) {
    var out = [];
    String(text).split('\n').forEach(function (para) {
      var words = para.split(/\s+/), line = '';
      words.forEach(function (w) {
        var t = line ? line + ' ' + w : w;
        if (line && font.widthOfTextAtSize(t, size) > maxW) { out.push(line); line = w; } else line = t;
      });
      out.push(line);
    });
    return out;
  }

  async function buildPdf(P, baseBytes, doc, signers, opts) {
    opts = opts || {};
    var pdf = await P.PDFDocument.load(baseBytes, { ignoreEncryption: true });
    try { pdf.getForm().flatten(); } catch (e) {}
    var font = await pdf.embedFont(P.StandardFonts.Helvetica);
    var bold = await pdf.embedFont(P.StandardFonts.HelveticaBold);
    var black = P.rgb(0, 0, 0);
    var byId = {}; (signers || []).forEach(function (s) { byId[s.id] = s; });
    var imgCache = {};
    async function img(dataUrl) {
      if (!dataUrl) return null;
      if (!imgCache[dataUrl]) { try { imgCache[dataUrl] = await pdf.embedPng(dataUrl); } catch (e) { imgCache[dataUrl] = null; } }
      return imgCache[dataUrl];
    }
    var pages = pdf.getPages();
    var items = (doc.items || []).slice();
    for (var n = 0; n < items.length; n++) {
      var it = items[n];
      var page = pages[(it.page || 1) - 1]; if (!page) continue;
      var R = ((page.getRotation().angle % 360) + 360) % 360;
      var mw = page.getWidth(), mh = page.getHeight();
      var dw = (R === 90 || R === 270) ? mh : mw, dh = (R === 90 || R === 270) ? mw : mh;
      var X = it.x * dw, Y = it.y * dh, W = it.w * dw, H = it.h * dh;
      if ((TEXTY[it.kind] && !String(it.text || '').trim()) || ((it.kind === 'check' || it.kind === 'radio') && it.off)) continue;   // empty form fields print nothing
      if (isFill(it) && !it.signedAt) continue;   // a signer's box prints only once they sign
      if ((it.kind === 'name' || it.kind === 'email') && !it.signedAt) continue;
      if (TEXTY[it.kind] || (it.kind === 'date' && it.signedAt && it.text)) {
        var fs = it.fs || 10, lh = fs * 1.2;
        var lines = wrap(font, safe(it.text), fs, Math.max(8, W - 2));
        for (var l = 0; l < lines.length; l++) {
          var by = Y + fs * 0.95 + l * lh;
          if (l > 0 && by > Y + H + fs * 0.5) break;
          var p = rotMap(R, mw, mh, X + 1, by);
          // White behind the words only (like Dotloop), from the bottom of the letters to their top,
          // so it hides form text under them; the rest of the line and the page stay showing.
          var tw = font.widthOfTextAtSize(lines[l], fs);
          var q = rotMap(R, mw, mh, X - 1, by + fs * 0.24);
          page.drawRectangle({ x: q.x, y: q.y, width: tw + 5, height: fs * 1.26, color: P.rgb(1, 1, 1), rotate: P.degrees(q.rot) });
          page.drawText(lines[l], { x: p.x, y: p.y, size: fs, font: font, color: black, rotate: P.degrees(p.rot) });
        }
      } else if (it.kind === 'strike') {
        var a = rotMap(R, mw, mh, X, Y + H / 2), b = rotMap(R, mw, mh, X + W, Y + H / 2);
        page.drawLine({ start: { x: a.x, y: a.y }, end: { x: b.x, y: b.y }, thickness: 1.3, color: black });
      } else if (it.kind === 'check') {
        var sz = Math.max(7, Math.min(W, H) * 1.1), cw = font.widthOfTextAtSize('X', sz);
        var pc = rotMap(R, mw, mh, X + (W - cw) / 2, Y + H / 2 + sz * 0.35);
        page.drawText('X', { x: pc.x, y: pc.y, size: sz, font: font, color: black, rotate: P.degrees(pc.rot) });
      } else if (it.kind === 'radio') {
        var rr = Math.max(1.6, Math.min(W, H) * 0.3), pr = rotMap(R, mw, mh, X + W / 2, Y + H / 2);
        page.drawCircle({ x: pr.x, y: pr.y, size: rr, color: black });
      } else if ((it.kind === 'sig' || it.kind === 'init') && it.signedAt) {
        var s = byId[it.signedBy] || {};
        var im = await img(it.kind === 'sig' ? s.sigImg : s.initImg);
        if (!im) continue;
        var ratio = im.width / im.height, iw = W, ih = W / ratio;
        if (ih > H) { ih = H; iw = H * ratio; }
        var pi = rotMap(R, mw, mh, X, Y + H - (H - ih) / 2);
        page.drawImage(im, { x: pi.x, y: pi.y, width: iw, height: ih, rotate: P.degrees(pi.rot) });
        // Every signature and initial carries when it was signed, right under it.
        var st = safe(stamp(it.signedAt, it.kind === 'init', it.stamp)), ss = it.kind === 'init' ? 4.2 : 5;
        var ps = rotMap(R, mw, mh, X, Y + H + ss + 0.8);
        page.drawText(st, { x: ps.x, y: ps.y, size: ss, font: font, color: P.rgb(0.15, 0.25, 0.55), rotate: P.degrees(ps.rot) });
      }
    }
    if (opts.cert !== false) await certificate(P, pdf, font, bold, doc, signers || [], opts, img);
    return await pdf.save();
  }

  async function certificate(P, pdf, font, bold, doc, signers, opts, img) {
    var W = 612, H = 792, M = 48;
    var gray = P.rgb(0.42, 0.45, 0.5), dark = P.rgb(0.1, 0.11, 0.14), line = P.rgb(0.86, 0.87, 0.9);
    var page = pdf.addPage([W, H]), y = H - M;
    function newPage() { page = pdf.addPage([W, H]); y = H - M; }
    function need(h) { if (y - h < M + 20) newPage(); }
    function text(t, size, f, color, x, maxW) {
      var ls = wrap(f || font, safe(t), size, maxW || (W - 2 * M - ((x || M) - M)));
      ls.forEach(function (ln) { need(size * 1.35); page.drawText(ln, { x: x || M, y: y - size, size: size, font: f || font, color: color || dark }); y -= size * 1.35; });
    }
    function rule() { need(12); page.drawLine({ start: { x: M, y: y - 4 }, end: { x: W - M, y: y - 4 }, thickness: 0.7, color: line }); y -= 14; }
    text('Signing certificate', 20, bold);
    y -= 4;
    text(doc.name || 'Document', 12, bold);
    text('Document ID: ' + (doc.id || ''), 9, font, gray);
    if (doc.status === 'done') text('Completed: ' + fmtTime(doc.doneAt), 9, font, gray);
    else text('Status: not finished yet. Copy made ' + fmtTime(Date.now()), 9, font, P.rgb(0.7, 0.3, 0.1));
    if (doc.fingerprint) text('Document fingerprint (SHA-256): ' + doc.fingerprint, 8, font, gray);
    y -= 6; rule();
    text('Signers', 12, bold); y -= 2;
    var byIdC = {}; signers.forEach(function (s) { byIdC[s.id] = s; });
    for (var i = 0; i < signers.length; i++) {
      var s = signers[i];
      need(70);
      var top = y;
      text((s.name || '') + '  (' + (s.role || '') + ')', 10, bold, dark, M, 330);
      text(s.email || '', 9, font, gray, M, 330);
      if (s.consentAt) text('Agreed to sign electronically: ' + fmtTime(s.consentAt), 8.5, font, gray, M, 330);
      if (s.viewedAt) text('Opened: ' + fmtTime(s.viewedAt), 8.5, font, gray, M, 330);
      if (s.signedAt) text('Signed: ' + fmtTime(s.signedAt) + (s.ip ? '   IP ' + s.ip : ''), 8.5, font, gray, M, 330);
      if (s.declinedAt) text('Declined: ' + fmtTime(s.declinedAt) + (s.declineReason ? ' - ' + s.declineReason : ''), 8.5, font, P.rgb(0.7, 0.1, 0.1), M, 330);
      if (!s.signedAt && !s.declinedAt) text('Not signed yet', 8.5, font, P.rgb(0.7, 0.3, 0.1), M, 330);
      var im = await img(s.sigImg);
      if (im && page) {
        var ih = 34, iw = Math.min(170, ih * im.width / im.height);
        page.drawImage(im, { x: W - M - iw, y: top - ih - 2, width: iw, height: ih });
      }
      y -= 8;
    }
    // What each signer typed, checked or picked, so their answers are on the record too.
    var filled = (doc.items || []).filter(function (it) { return isFill(it) && it.signedAt; })
      .sort(function (a, b) { return (a.page - b.page) || (a.y - b.y) || (a.x - b.x); });
    if (filled.length) {
      rule();
      text('Filled in by signers', 12, bold); y -= 2;
      filled.forEach(function (it) {
        var s = byIdC[it.signedBy] || {};
        var val = it.kind === 'check' ? (it.off ? 'left unchecked' : 'checked') : (it.kind === 'radio' ? (it.off ? '' : 'picked') : (it.text ? '"' + it.text + '"' : 'left blank'));
        if (!val) return;
        text('Page ' + it.page + (it.label ? ', ' + it.label : '') + ': ' + val + ' by ' + (s.name || it.role) + ', ' + fmtTime(it.signedAt) + '.', 9);
      });
    }
    var changes = (doc.items || []).filter(function (it) { return it.after && (it.kind === 'text' || it.kind === 'strike' || it.kind === 'check'); })
      .sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    if (changes.length) {
      rule();
      text('Changes made after signing', 12, bold); y -= 2;
      changes.forEach(function (c) {
        var what = c.kind === 'text' ? 'text added "' + (c.text || '') + '"' : (c.kind === 'strike' ? 'text struck through' : 'box checked');
        var inits = (doc.items || []).filter(function (i) { return i.auto && i.forId === c.id; });
        var done = inits.filter(function (i) { return i.signedAt; }).map(function (i) { return i.role; });
        var tail = inits.length ? (done.length === inits.length ? ' Initialed by ' + done.join(', ') + '.' : ' Initials still needed from ' + inits.filter(function (i) { return !i.signedAt; }).map(function (i) { return i.role; }).join(', ') + '.') : '';
        text('Page ' + c.page + ': ' + what + ' by ' + (c.by || 'the agent') + ', ' + fmtTime(c.at) + '.' + tail, 9);
      });
    }
    if (opts.audit && opts.audit.length) {
      rule();
      text('Activity', 12, bold); y -= 2;
      opts.audit.forEach(function (a) { text(fmtTime(a.at) + '   ' + (a.what || '') + (a.ip ? '   (IP ' + a.ip + ')' : ''), 8, font, gray); });
    }
    rule();
    text('Signed electronically with NestTrack. Each signer agreed to use electronic records and signatures, could ask for a paper copy, and received a copy of the finished document. The fingerprint is a SHA-256 hash of the original PDF and every field, change and signature on it; any change to the content gives a different fingerprint.', 8, font, gray);
  }

  window.NTSign = { buildPdf: buildPdf, roleColor: roleColor, fmtTime: fmtTime, safe: safe, stamp: stamp, isFill: isFill };
})();
