/*
 * Office fayllarini o'girish: Word (.docx) va PowerPoint (.pptx).
 * Fayl brauzerning o'zida ochiladi va qayta yig'iladi — hech qayerga yuborilmaydi.
 * Shrift, rang, qalin/kursiv, jadval, rasm, animatsiya va slayd dizayni saqlanadi:
 * faqat matn bo'laklari (Word: w:t, PowerPoint/diagrammalar: a:t) o'zgartiriladi.
 */
(function (global) {
  'use strict';

  var C = global.UzConvert;
  var W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  var A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  var P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  var XML_NS = 'http://www.w3.org/XML/1998/namespace';
  var JSZIP_SRC = 'js/vendor/jszip.min.js';

  /*
   * Fayl turlari va ulardagi matnli qismlar.
   * mode: 'w'  — Word matni (w:p / w:r / w:t)
   *       'a'  — DrawingML matni (a:p / a:r / a:t): slaydlar, SmartArt, diagrammalar
   *       'a-' — DrawingML, lekin bo'sh joy yozuvlari ("Click to add title") o'tkazib yuboriladi
   */
  var KINDS = {
    docx: {
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      main: 'word/document.xml',
      parts: [
        [/^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/, 'w'],
        [/^word\/(charts\/chart\d+|diagrams\/(data|drawing)\d+)\.xml$/, 'a']
      ]
    },
    pptx: {
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      main: 'ppt/presentation.xml',
      parts: [
        [/^ppt\/(slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/, 'a'],
        [/^ppt\/(charts\/chart\d+|diagrams\/(data|drawing)\d+)\.xml$/, 'a'],
        [/^ppt\/(slideLayouts\/slideLayout\d+|slideMasters\/slideMaster\d+)\.xml$/, 'a-']
      ]
    }
  };

  var loading = null;
  function loadJSZip() {
    if (global.JSZip) return Promise.resolve(global.JSZip);
    if (loading) return loading;
    loading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = JSZIP_SRC;
      s.onload = function () { global.JSZip ? resolve(global.JSZip) : reject(new Error('JSZip')); };
      s.onerror = function () { loading = null; reject(new Error('JSZip yuklanmadi')); };
      document.head.appendChild(s);
    });
    return loading;
  }

  function isZip(buf) {
    var b = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    return b.length === 4 && b[0] === 0x50 && b[1] === 0x4B; // "PK"
  }
  /* Eski ikkilik format (.doc, .ppt) */
  function isOldOffice(buf) {
    var b = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    return b.length === 4 && b[0] === 0xD0 && b[1] === 0xCF && b[2] === 0x11 && b[3] === 0xE0;
  }

  function closest(el, ns, name) {
    var n = el.parentNode;
    while (n && n.nodeType === 1) {
      if (n.localName === name && n.namespaceURI === ns) return n;
      n = n.parentNode;
    }
    return null;
  }

  function add(groups, p, seg) {
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(seg);
  }

  /*
   * Word matnini paragraflar bo'yicha guruhlash.
   * Har bir paragraf: [{ node: w:t | null, text }] — tab va qator ko'chishi node'siz.
   */
  function collectW(root, groups) {
    var all = root.getElementsByTagNameNS(W, '*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var ln = el.localName;
      if (ln !== 't' && ln !== 'tab' && ln !== 'br' && ln !== 'cr') continue;
      // faqat matn bo'laklari ichidagilar (w:tabs ichidagi tab to'xtash nuqtalari emas)
      if (!el.parentNode || el.parentNode.localName !== 'r') continue;
      var p = closest(el, W, 'p');
      if (!p) continue;
      add(groups, p, ln === 't' ? { node: el, text: el.textContent } : { node: null, text: ln === 'tab' ? '\t' : '\n' });
    }
    return groups;
  }

  /* Shakl (p:sp) bo'sh joy belgisimi (placeholder): p:nvSpPr / p:nvPr / p:ph */
  function isPlaceholderShape(sp) {
    for (var c = sp.firstElementChild; c; c = c.nextElementSibling) {
      if (c.localName !== 'nvSpPr') continue;
      for (var d = c.firstElementChild; d; d = d.nextElementSibling) {
        if (d.localName !== 'nvPr') continue;
        for (var e = d.firstElementChild; e; e = e.nextElementSibling) {
          if (e.localName === 'ph') return true;
        }
      }
    }
    return false;
  }

  /* DrawingML (PowerPoint, SmartArt, diagrammalar) matnini paragraflar bo'yicha guruhlash */
  function collectA(root, groups, skipPlaceholders) {
    var phCache = new Map();
    var all = root.getElementsByTagNameNS(A, '*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var ln = el.localName;
      if (ln !== 't' && ln !== 'br') continue;
      var parent = el.parentNode;
      if (!parent) continue;
      if (ln === 't' && parent.localName !== 'r' && parent.localName !== 'fld') continue;
      var p = closest(el, A, 'p');
      if (!p) continue;
      if (skipPlaceholders) {
        var sp = closest(el, P, 'sp');
        if (sp) {
          if (!phCache.has(sp)) phCache.set(sp, isPlaceholderShape(sp));
          if (phCache.get(sp)) continue;
        }
      }
      add(groups, p, ln === 't' ? { node: el, text: el.textContent } : { node: null, text: '\n' });
    }
    return groups;
  }

  function collect(root, mode) {
    var groups = new Map();
    if (mode === 'w') return collectW(root, groups);
    return collectA(root, groups, mode === 'a-');
  }

  /* O'girish funksiyasi: matn -> { s: [manba indekslari], o: [natija bo'laklari] } */
  function mapper(from, to, opts) {
    return function (text) { return C.convertMapped(text, from, to, opts); };
  }
  /* Faqat tutuq belgilarini to'g'rilash (uzunlik o'zgarmaydi) */
  function apostropheMapper(text) {
    var out = C.normalizeApostrophes(text);
    var m = { s: [], o: [] };
    for (var i = 0; i < out.length; i++) { m.s.push(i); m.o.push(out.charAt(i)); }
    return m;
  }

  /* Paragrafni o'girish; o'zgargan bo'lsa true qaytaradi */
  function convertParagraph(segs, mapFn) {
    var full = '';
    var starts = [];
    segs.forEach(function (s) { starts.push(full.length); full += s.text; });
    if (!full) return false;
    var m = mapFn(full);
    var outs = segs.map(function () { return ''; });
    var k = 0;
    for (var i = 0; i < m.o.length; i++) {
      var src = m.s[i];
      while (k + 1 < segs.length && starts[k + 1] <= src) k++;
      if (segs[k].node) outs[k] += m.o[i];
    }
    var changed = false;
    segs.forEach(function (s, j) {
      if (!s.node || s.text === outs[j]) return;
      s.node.textContent = outs[j];
      if (s.node.namespaceURI === W) s.node.setAttributeNS(XML_NS, 'xml:space', 'preserve');
      changed = true;
    });
    return changed;
  }

  function serialize(doc) {
    var xml = new XMLSerializer().serializeToString(doc);
    if (xml.indexOf('<?xml') !== 0) xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' + xml;
    return xml;
  }

  function parse(xml) {
    var doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('XML xatosi');
    return doc;
  }

  /* Faylni ochish va turini aniqlash: { zip, kind: 'docx' | 'pptx' } */
  function open(buf) {
    if (isOldOffice(buf)) return Promise.reject(new Error('old-office'));
    if (!isZip(buf)) return Promise.reject(new Error('not-office'));
    return loadJSZip().then(function (JSZip) { return JSZip.loadAsync(buf); }).then(function (zip) {
      for (var kind in KINDS) {
        if (zip.file(KINDS[kind].main)) return { zip: zip, kind: kind };
      }
      throw new Error('not-office');
    });
  }

  function partMode(kind, name) {
    var list = KINDS[kind].parts;
    for (var i = 0; i < list.length; i++) if (list[i][0].test(name)) return list[i][1];
    return null;
  }

  function numOf(name) { var m = name.match(/(\d+)\.xml$/); return m ? +m[1] : 0; }

  function paraLines(doc, mode, ns) {
    var groups = collect(doc, mode);
    var paras = doc.getElementsByTagNameNS(ns, 'p');
    var lines = [];
    for (var i = 0; i < paras.length; i++) {
      var segs = groups.get(paras[i]);
      if (segs) lines.push(segs.map(function (s) { return s.text; }).join(''));
      else if (mode === 'w') lines.push('');
    }
    return lines;
  }

  /*
   * Faylning asosiy matnini ko'rib chiqish uchun olish.
   * Qaytaradi: { kind, text, count } — count: PowerPoint'da slaydlar soni.
   */
  function inspect(buf) {
    return open(buf).then(function (f) {
      if (f.kind === 'docx') {
        return f.zip.file('word/document.xml').async('string').then(function (xml) {
          var text = paraLines(parse(xml), 'w', W).join('\n').replace(/\n{3,}/g, '\n\n').trim();
          return { kind: 'docx', text: text, count: 0 };
        });
      }
      var slides = Object.keys(f.zip.files)
        .filter(function (n) { return /^ppt\/slides\/slide\d+\.xml$/.test(n); })
        .sort(function (a, b) { return numOf(a) - numOf(b); });
      return Promise.all(slides.map(function (n) { return f.zip.file(n).async('string'); })).then(function (xmls) {
        var text = xmls.map(function (xml) {
          return paraLines(parse(xml), 'a', A).filter(function (l) { return l.trim(); }).join('\n');
        }).filter(Boolean).join('\n\n');
        return { kind: 'pptx', text: text, count: slides.length };
      });
    });
  }

  /* Eski nom bilan moslik: faqat matnni qaytaradi */
  function extractText(buf) { return inspect(buf).then(function (r) { return r.text; }); }

  /* Faylni o'girib, xuddi shu turdagi yangi fayl (Blob) qaytarish */
  function convertFile(buf, from, to, opts) {
    return open(buf).then(function (f) {
      var fn = mapper(from, to, opts);
      var names = Object.keys(f.zip.files).filter(function (n) { return partMode(f.kind, n); });
      return Promise.all(names.map(function (name) {
        return f.zip.file(name).async('string').then(function (xml) {
          var doc = parse(xml);
          var changed = false;
          collect(doc, partMode(f.kind, name)).forEach(function (segs) { if (convertParagraph(segs, fn)) changed = true; });
          if (changed) f.zip.file(name, serialize(doc));
        });
      })).then(function () {
        return f.zip.generateAsync({ type: 'blob', mimeType: KINDS[f.kind].mime, compression: 'DEFLATE' });
      });
    });
  }

  /*
   * Word qo'shimchasi uchun: OOXML matnini (Word API getOoxml() natijasi — "pkg:package"
   * yoki oddiy w:document) o'girish. Faqat /word/document.xml qismidagi matnga tegiladi.
   * Qaytaradi: { xml, changed }
   */
  var PKG = 'http://schemas.microsoft.com/office/2006/xmlPackage';
  function transformXml(xml, mapFn) {
    var doc = parse(xml);
    var roots = [];
    var parts = doc.getElementsByTagNameNS(PKG, 'part');
    for (var i = 0; i < parts.length; i++) {
      var name = parts[i].getAttributeNS(PKG, 'name') || parts[i].getAttribute('pkg:name') || '';
      if (/^\/word\/document\.xml$/i.test(name)) roots.push(parts[i]);
    }
    if (!parts.length) roots.push(doc);
    var changed = false;
    roots.forEach(function (root) {
      collect(root, 'w').forEach(function (segs) { if (convertParagraph(segs, mapFn)) changed = true; });
    });
    return { xml: changed ? serialize(doc) : xml, changed: changed };
  }

  global.UzDocx = {
    mapper: mapper,
    apostropheMapper: apostropheMapper,
    transformXml: transformXml,
    /* Fayl nomi bo'yicha: 'docx' | 'pptx' | null */
    kindOfName: function (name) {
      var m = /\.(docx|pptx)$/i.exec(name || '');
      return m ? m[1].toLowerCase() : null;
    },
    isOfficeName: function (name) { return /\.(docx|pptx)$/i.test(name || ''); },
    isOldOfficeName: function (name) { return /\.(doc|ppt)$/i.test(name || ''); },
    isDocxName: function (name) { return /\.docx$/i.test(name || ''); },
    isDocName: function (name) { return /\.doc$/i.test(name || ''); },
    inspect: inspect,
    extractText: extractText,
    convertFile: convertFile,
    convertDocx: convertFile
  };
})(window);
