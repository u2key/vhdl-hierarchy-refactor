'use strict';
// Bytes <-> text for uploaded sources. Encoding, BOM and CRLF line endings are remembered so that
// untouched lines come back byte-identical; inside the tool the text is BOM-less and uses LF.
const iconv = require('iconv-lite');

function decode(buf) {
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const body = bom ? buf.subarray(3) : buf;
  let enc = null; // null: plain ASCII, any encoding fits
  let text = null;
  if (bom || body.some(b => b >= 0x80)) {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
      enc = 'utf-8';
    } catch {
      // the order matters: EUC-JP bytes often look like Shift_JIS half-width kana, hardly ever vice versa
      for (const e of ['euc-jp', 'cp932', 'latin1']) {
        text = iconv.decode(body, e);
        enc = e;
        if (iconv.encode(text, e).equals(body)) break;
      }
    }
  } else text = body.toString('latin1');
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  return { text: crlf ? text.replace(/\r\n/g, '\n') : text, enc, bom, crlf };
}

/** Text as stored in the file (BOM and line endings restored). */
function rawText(text, fmt) {
  return (fmt.bom ? '\ufeff' : '') + (fmt.crlf ? text.replace(/\r?\n/g, '\r\n') : text);
}

function encode(text, enc) {
  return !enc || enc === 'utf-8' ? Buffer.from(text, 'utf8') : iconv.encode(text, enc);
}

function canEncode(text, enc) {
  return !enc || enc === 'utf-8' || iconv.decode(iconv.encode(text, enc), enc) === text;
}

module.exports = { decode, encode, rawText, canEncode };
