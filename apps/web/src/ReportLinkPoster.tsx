import { useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@ledger/ui';
import { encodeQr, QR_QUIET_ZONE, qrPath, QrTextTooLong, type QrCode } from './qr-code.js';
import { qrStructure } from './qr-code-check.js';

/** What marks the document while the page for a reporting link is printed, so that nothing else is (print.css). */
const PRINT_PAGE = 'report-link';

/**
 * The code for an address, or the sentence that says why none is drawn. A code whose patterns the check does not
 * find sound is not drawn: one that does not scan is worse than none.
 */
export function drawableCode(address: string): { code: QrCode } | { reason: string } {
  try {
    const code = encodeQr(address);
    const structure = qrStructure(code.modules);
    if (structure.problems.length > 0 || structure.mask !== code.mask) {
      return {
        reason: 'Ledger could not draw a code for this address that it had checked. Use the address in letters.',
      };
    }
    return { code };
  } catch (error) {
    if (error instanceof QrTextTooLong) return { reason: error.message };
    throw error;
  }
}

/**
 * The code as a drawing made here, in the page: always dark on white, whatever the theme, with the quiet zone the
 * standard asks for. The address is in no attribute, image address or request.
 */
export function QrCodeDrawing({ code, label, className }: { code: QrCode; label: string; className?: string }) {
  const side = code.size + QR_QUIET_ZONE * 2;
  return (
    <svg
      className={className}
      role="img"
      aria-label={label}
      viewBox={`0 0 ${side} ${side}`}
      shapeRendering="crispEdges"
      data-qr-modules={code.size}
    >
      <rect width={side} height={side} fill="#ffffff" />
      <path d={qrPath(code)} fill="#000000" />
    </svg>
  );
}

/** Prints the page for the reporting link alone: the mark is taken off again when the browser has printed. */
function printPoster() {
  const root = document.documentElement;
  root.setAttribute('data-print-page', PRINT_PAGE);
  window.addEventListener('afterprint', () => root.removeAttribute('data-print-page'), { once: true });
  window.print();
}

/**
 * A reporting link at the moment it is issued: its code, the address in letters, and a page to print for a wall or a
 * vehicle. Ledger keeps no copy of the link, so this is the only time either can be shown.
 */
export function IssuedReportLink({
  address,
  label,
  organization,
}: {
  address: string;
  label: string;
  organization: string;
}) {
  const drawn = useMemo(() => drawableCode(address), [address]);
  const code = 'code' in drawn ? drawn.code : null;
  useEffect(() => () => document.documentElement.removeAttribute('data-print-page'), []);
  const codeLabel = `QR code of the reporting link for “${label}”`;
  return (
    <div className="safety-report-receipt" data-testid="issued-report-link">
      <p>
        The link for “{label}”. Copy or print it now: Ledger keeps no copy, so neither the link nor its code can be
        shown again once you leave this screen.
      </p>
      {code ? (
        <QrCodeDrawing code={code} label={codeLabel} className="report-link-code" />
      ) : (
        <p className="safety-form-note" data-testid="report-link-no-code">
          {'reason' in drawn ? drawn.reason : ''}
        </p>
      )}
      <p className="safety-report-code">{address}</p>
      <div className="safety-report-actions">
        <Button onClick={printPoster}>Print a page for this link</Button>
      </div>
      {createPortal(
        <section className="report-link-poster" aria-label="Page to print for the reporting link">
          <p className="report-link-poster-organization">{organization}</p>
          <h1>Report a safety concern</h1>
          <p className="report-link-poster-label">{label}</p>
          {code && <QrCodeDrawing code={code} label={codeLabel} className="report-link-poster-code" />}
          <p className="report-link-poster-address">{address}</p>
          <p>
            Anyone can send a safety report to {organization} here without signing in: scan the code with a phone’s
            camera, or type the address above into a browser.
          </p>
          <p>
            The page asks what you saw, when and where. Ledger keeps no account, address or browser details with the
            report. A way to reach you is optional; if you give one, the people cleared to read safety reports can see
            it.
          </p>
          <p>
            You are shown a receipt code once. With it, the same page tells you whether your report is received or
            closed, and nothing else.
          </p>
        </section>,
        document.body,
      )}
    </div>
  );
}
