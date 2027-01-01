import api from '../api';
import { apiBase, isNative } from './server';

/**
 * Save a paper the server draws — a statement, a voucher, a receipt, a
 * document — as a PDF on this device.
 *
 * In the browser the file is fetched with the usual header and handed to a
 * download link, so it lands in Downloads under a sensible name. In the
 * phone app a new tab cannot carry a header, so the token goes on the link
 * and the system's own viewer opens it, with its share and save buttons.
 *
 * `params` are extra query fields (a date range, say). The reader's time
 * zone is always sent, so the dates on the page are the reader's.
 */
export async function savePdf(path, filename, params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  try {
    query.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  } catch {
    /* an old browser: the shop's zone will do */
  }
  if (isNative()) {
    query.set('token', localStorage.getItem('pos_token') || '');
    window.open(`${apiBase()}${path}?${query}`, '_blank');
    return;
  }
  const res = await api.get(path, { params: Object.fromEntries(query), responseType: 'blob' });
  const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = String(filename || 'paper.pdf').replace(/[^\w.-]+/g, '-');
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** What went wrong, in words — a blob error body has to be read before it says. */
export async function pdfError(err, fallback = 'Could not make the PDF') {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try {
      return JSON.parse(await data.text()).error || fallback;
    } catch {
      return fallback;
    }
  }
  return data?.error || fallback;
}
