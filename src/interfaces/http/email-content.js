/** Sanitiza HTML de campanhas para limitar o conteúdo a marcação segura de e-mail. */
import xss from 'xss';

const allowedTextColors = new Map([
  ['#000000', '#000000'],
  ['#d93025', '#d93025'],
  ['#1a73e8', '#1a73e8'],
  ['#188038', '#188038'],
  ['#f29900', '#f29900'],
  ['rgb(0,0,0)', '#000000'],
  ['rgb(217,48,37)', '#d93025'],
  ['rgb(26,115,232)', '#1a73e8'],
  ['rgb(24,128,56)', '#188038'],
  ['rgb(242,153,0)', '#f29900']
]);
const allowedFontSizes = new Set(['12px', '14px', '16px', '18px', '24px', '32px']);
const allowedFontFamilies = new Map([
  ['arial,sans-serif', 'Arial, sans-serif'],
  ['georgia,serif', 'Georgia, serif'],
  ['tahoma,sans-serif', 'Tahoma, sans-serif'],
  ['trebuchet ms,sans-serif', 'Trebuchet MS, sans-serif'],
  ['verdana,sans-serif', 'Verdana, sans-serif']
]);

const campaignHtmlWhitelist = {
  a: ['href', 'title'],
  blockquote: [],
  br: [],
  div: [],
  em: [],
  h1: [],
  h2: [],
  h3: [],
  img: ['src', 'alt', 'width', 'style'],
  li: [],
  ol: [],
  p: [],
  span: ['style'],
  strong: [],
  u: [],
  ul: []
};

function escapeAttributeValue(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;');
}

function safeUrl(value, allowMailto, allowedInlineCids) {
  if (value.startsWith('cid:') && allowedInlineCids.has(value.slice(4))) {
    return value;
  }
  try {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      (url.protocol !== 'https:' && !(allowMailto && url.protocol === 'mailto:'))
    ) {
      return '';
    }
    return url.href;
  } catch {
    return '';
  }
}

/** Remove tags executáveis, atributos arbitrários e URLs não HTTPS nas imagens. */
export function sanitizeCampaignHtml(html, inlineImageCids = []) {
  const allowedInlineCids = new Set(inlineImageCids);
  return xss(html || '', {
    whiteList: campaignHtmlWhitelist,
    stripIgnoreTag: true,
    stripIgnoreTagBody: ['script', 'style', 'iframe', 'object', 'svg', 'math'],
    onTagAttr(tag, name, value) {
      let safeValue = '';
      if (tag === 'a' && name === 'href') {
        safeValue = safeUrl(value, true, allowedInlineCids);
      } else if (tag === 'img' && name === 'src') {
        safeValue = safeUrl(value, false, allowedInlineCids);
      } else if ((tag === 'a' && name === 'title') || (tag === 'img' && name === 'alt')) {
        safeValue = value.slice(0, 300);
      } else if (tag === 'span' && name === 'style') {
        const styles = new Map(value.split(';').map((declaration) => {
          const separator = declaration.indexOf(':');
          return separator < 0
            ? ['', '']
            : [
              declaration.slice(0, separator).trim().toLowerCase(),
              declaration.slice(separator + 1).trim()
            ];
        }));
        const safeStyles = [];
        const colorValue = styles.get('color')?.toLowerCase().replace(/\s/g, '');
        const color = allowedTextColors.get(colorValue);
        if (color) {
          safeStyles.push(`color:${color}`);
        }
        const fontSize = styles.get('font-size')?.toLowerCase();
        if (allowedFontSizes.has(fontSize)) {
          safeStyles.push(`font-size:${fontSize}`);
        }
        const fontFamilyValue = styles.get('font-family')
          ?.toLowerCase().replace(/["'\s]/g, '');
        const fontFamily = allowedFontFamilies.get(fontFamilyValue);
        if (fontFamily) {
          safeStyles.push(`font-family:${fontFamily}`);
        }
        if (safeStyles.length) {
          safeValue = safeStyles.join(';');
        }
      } else if (tag === 'img' && name === 'width' && /^\d{1,3}$/.test(value)) {
        const width = Number(value);
        safeValue = width > 0 && width <= 600 ? String(width) : '';
      } else if (
        tag === 'img' &&
        name === 'style' &&
        value.replace(/\s/g, '').toLowerCase() === 'max-width:100%;height:auto;display:block'
      ) {
        safeValue = 'max-width:100%;height:auto;display:block';
      }
      return safeValue ? `${name}="${escapeAttributeValue(safeValue)}"` : '';
    }
  });
}
