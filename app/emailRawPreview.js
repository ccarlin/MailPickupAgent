const MAX_PREVIEW_CHARS = 1024 * 1024;

function extractHeaders(raw) {
  const match = /\r?\n\r?\n/.exec(raw);
  return match ? raw.slice(0, match.index) : raw;
}

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderRawPreview(raw, headersOnly) {
  let content = headersOnly ? extractHeaders(raw) : raw;
  const truncated = content.length > MAX_PREVIEW_CHARS;
  if (truncated) content = content.slice(0, MAX_PREVIEW_CHARS);

  let escaped = escapeHtml(content);
  if (truncated) escaped += '\n\n[Preview truncated at 1 MB.]';

  const title = headersOnly ? 'Email Headers' : 'Raw Email';
  return '<!DOCTYPE html>\n' +
    '<html><head><meta charset="utf-8"><title>' + title + '</title>' +
    '<style>html,body{margin:0;padding:0;background:#fff;color:#1e293b;}' +
    'pre{margin:0;padding:12px;font:12px/1.5 Consolas,"Courier New",monospace;white-space:pre-wrap;word-break:break-all;}</style>' +
    '</head><body><pre>' + escaped + '</pre></body></html>';
}

module.exports = { extractHeaders, renderRawPreview, MAX_PREVIEW_CHARS };
